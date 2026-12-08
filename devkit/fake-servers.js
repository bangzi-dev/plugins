'use strict';

// Protocol test doubles for check plugins.
//
// Each builder returns a handler for `createMockHost({net: {routes}})`, so a
// plugin's `host.net.connect` lands on a real in-process socket and both sides
// exchange real bytes — the only fiction is that the peer is not a database.
//
// A double is a claim about the wire format, and a claim the plugin itself made
// proves nothing: the PostgreSQL fake once sent a single ParameterStatus because
// the plugin assumed that was all there is, and both agreed right past a server
// that sends a dozen. Where this file disagrees with a running server, the
// server is right — mirror what you capture, do not mirror the plugin.

const nodeCrypto = require('node:crypto');

function int32BE(value) {
  const buf = Buffer.alloc(4);
  buf.writeInt32BE(value);
  return buf;
}

function int32LE(value) {
  const buf = Buffer.alloc(4);
  buf.writeInt32LE(value);
  return buf;
}

function cstring(text) {
  return Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0])]);
}

// ---------------------------------------------------------------- SCRAM ----

// Server half of SCRAM-SHA-256, used by the PostgreSQL and MongoDB fakes.
function scramServer(password) {
  const salt = Buffer.from('0123456789abcdef', 'utf8');
  const iterations = 4096;
  let clientFirstBare = null;
  let serverFirst = null;

  return {
    first(clientFirstMessage) {
      clientFirstBare = clientFirstMessage.slice(3); // drop the "n,," gs2 header
      const nonceField = clientFirstBare.split(',').filter((part) => part.indexOf('r=') === 0)[0];
      const serverNonce = nonceField.slice(2) + 'serverNoncePart';
      serverFirst = 'r=' + serverNonce + ',s=' + salt.toString('base64') + ',i=' + iterations;
      return serverFirst;
    },
    final(clientFinalMessage) {
      const parts = clientFinalMessage.split(',');
      const withoutProof = parts.slice(0, parts.length - 1).join(',');
      const proof = Buffer.from(parts[parts.length - 1].slice(2), 'base64');

      const saltedPassword = nodeCrypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256');
      const clientKey = nodeCrypto.createHmac('sha256', saltedPassword).update('Client Key').digest();
      const storedKey = nodeCrypto.createHash('sha256').update(clientKey).digest();
      const authMessage = clientFirstBare + ',' + serverFirst + ',' + withoutProof;
      const clientSignature = nodeCrypto.createHmac('sha256', storedKey).update(authMessage).digest();

      const expected = Buffer.alloc(clientKey.length);
      for (let i = 0; i < clientKey.length; i++) expected[i] = clientKey[i] ^ clientSignature[i];
      if (!expected.equals(proof)) throw new Error('fake SCRAM server: client proof mismatch');

      const serverKey = nodeCrypto.createHmac('sha256', saltedPassword).update('Server Key').digest();
      return 'v=' + nodeCrypto.createHmac('sha256', serverKey).update(authMessage).digest().toString('base64');
    },
  };
}

// ---------------------------------------------------------------- MySQL ----

function lenEncInt(value) {
  if (value < 251) return Buffer.from([value]);
  if (value < 65536) return Buffer.from([0xfc, value & 0xff, (value >> 8) & 0xff]);
  return Buffer.from([0xfd, value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff]);
}

function lenEncString(text) {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([lenEncInt(bytes.length), bytes]);
}

function mysqlPacket(seq, payload) {
  const header = Buffer.from([payload.length & 0xff, (payload.length >> 8) & 0xff, (payload.length >> 16) & 0xff, seq]);
  return Buffer.concat([header, payload]);
}

function mysqlGreeting(options) {
  const salt = options.salt;
  const capabilitiesLower = 0xffff;
  const capabilitiesUpper = 0x807f;
  return mysqlPacket(
    0,
    Buffer.concat([
      Buffer.from([10]),
      cstring(options.serverVersion || '8.0.36'),
      int32LE(42),
      Buffer.from(salt.slice(0, 8)),
      Buffer.from([0]),
      Buffer.from([capabilitiesLower & 0xff, (capabilitiesLower >> 8) & 0xff]),
      Buffer.from([45]),
      Buffer.from([2, 0]),
      Buffer.from([capabilitiesUpper & 0xff, (capabilitiesUpper >> 8) & 0xff]),
      Buffer.from([21]),
      Buffer.alloc(10),
      Buffer.concat([Buffer.from(salt.slice(8, 20)), Buffer.from([0])]),
      cstring(options.plugin || 'mysql_native_password'),
    ])
  );
}

function mysqlOk() {
  return Buffer.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]);
}

function mysqlErr(code, sqlState, message) {
  return Buffer.concat([Buffer.from([0xff, code & 0xff, (code >> 8) & 0xff, 0x23]), Buffer.from(sqlState, 'utf8'), Buffer.from(message, 'utf8')]);
}

function mysqlColumnDef(name) {
  return Buffer.concat([
    lenEncString('def'),
    lenEncString(''),
    lenEncString('t'),
    lenEncString('t'),
    lenEncString(name),
    lenEncString(name),
    Buffer.from([0x0c]),
    Buffer.from([45, 0]),
    Buffer.alloc(4),
    Buffer.from([0x03]),
    Buffer.from([0, 0]),
    Buffer.from([0]),
    Buffer.from([0, 0]),
  ]);
}

function mysqlResultSet(seq, columns, rows) {
  const parts = [mysqlPacket(seq, lenEncInt(columns.length))];
  let next = seq + 1;
  for (const name of columns) parts.push(mysqlPacket(next++, mysqlColumnDef(name)));
  parts.push(mysqlPacket(next++, Buffer.from([0xfe, 0, 0, 2, 0])));
  for (const row of rows) {
    const fields = [];
    for (const value of row) fields.push(value === null ? Buffer.from([0xfb]) : lenEncString(String(value)));
    parts.push(mysqlPacket(next++, Buffer.concat(fields)));
  }
  parts.push(mysqlPacket(next, Buffer.from([0xfe, 0, 0, 2, 0])));
  return Buffer.concat(parts);
}

function mysqlServer(options) {
  const opts = options || {};
  const salt = opts.salt || Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4', 'hex');
  const plugin = opts.plugin || 'mysql_native_password';

  return function (ctl) {
    ctl.push(mysqlGreeting({ salt: Array.from(salt), plugin: plugin, serverVersion: opts.serverVersion }));
    let authenticated = false;

    ctl.onWrite((buf) => {
      const length = buf[0] | (buf[1] << 8) | (buf[2] << 16);
      const seq = buf[3];
      const payload = buf.subarray(4, 4 + length);

      if (!authenticated) {
        if (opts.record) opts.record.push(Buffer.from(payload));
        if (opts.denyAuth) {
          ctl.push(mysqlPacket(seq + 1, mysqlErr(1045, '28000', 'Access denied for user')));
          return;
        }
        if (plugin === 'caching_sha2_password') {
          ctl.push(mysqlPacket(seq + 1, Buffer.from([0x01, opts.fullAuth ? 0x04 : 0x03])));
          if (!opts.fullAuth) ctl.push(mysqlPacket(seq + 2, mysqlOk()));
        } else {
          ctl.push(mysqlPacket(seq + 1, mysqlOk()));
        }
        authenticated = true;
        return;
      }

      if (payload[0] === 0x03) {
        ctl.push(mysqlResultSet(seq + 1, opts.columns || ['1'], opts.rows || [['1']]));
      }
    });
  };
}

// ----------------------------------------------------------- PostgreSQL ----

function pgMessage(type, payload) {
  return Buffer.concat([Buffer.from([type.charCodeAt(0)]), int32BE(payload.length + 4), payload]);
}

function pgError(severity, code, message) {
  return Buffer.concat([Buffer.from('S'), cstring(severity), Buffer.from('C'), cstring(code), Buffer.from('M'), cstring(message), Buffer.from([0])]);
}

function pgRowDescription(names) {
  const parts = [Buffer.from([names.length >> 8, names.length & 0xff])];
  for (const name of names) {
    parts.push(cstring(name));
    parts.push(int32BE(0)); // table oid
    parts.push(Buffer.from([0, 1])); // column number
    parts.push(int32BE(23)); // type oid
    parts.push(Buffer.from([0, 4])); // type size
    parts.push(int32BE(-1)); // type modifier
    parts.push(Buffer.from([0, 0])); // text format
  }
  return Buffer.concat(parts);
}

function pgDataRow(values) {
  const parts = [Buffer.from([values.length >> 8, values.length & 0xff])];
  for (const value of values) {
    if (value === null) {
      parts.push(int32BE(-1));
      continue;
    }
    const bytes = Buffer.from(String(value), 'utf8');
    parts.push(int32BE(bytes.length));
    parts.push(bytes);
  }
  return Buffer.concat(parts);
}

function pgServer(options) {
  const opts = options || {};
  const auth = opts.auth || 'trust';
  const md5Salt = Buffer.from('9f1c2b3a', 'hex');
  const scram = auth === 'scram' ? scramServer(opts.password || '') : null;
  let state = 'startup';

  function ready() {
    // A real server reports one ParameterStatus per runtime setting it wants the
    // client to know — a default PostgreSQL 17 sends about a dozen here. Emitting
    // a single one hides how many messages the startup phase really is.
    const params = opts.paramStatusCount || 12;
    for (let i = 0; i < params; i++) {
      ctl.push(pgMessage('S', Buffer.concat([cstring('bangzi_param_' + i), cstring(String(i))])));
    }
    ctl.push(pgMessage('S', Buffer.concat([cstring('server_version'), cstring('16.2')])));
    ctl.push(pgMessage('K', Buffer.concat([int32BE(1), int32BE(2)])));
    ctl.push(pgMessage('Z', Buffer.from('I')));
  }

  let ctl = null;

  return function (controller) {
    ctl = controller;
    ctl.onWrite((buf) => {
      if (state === 'startup') {
        if (auth === 'md5') {
          ctl.push(pgMessage('R', Buffer.concat([int32BE(5), md5Salt])));
          state = 'password';
          return;
        }
        if (auth === 'cleartext') {
          ctl.push(pgMessage('R', int32BE(3)));
          state = 'password';
          return;
        }
        if (auth === 'scram') {
          ctl.push(pgMessage('R', Buffer.concat([int32BE(10), cstring('SCRAM-SHA-256'), Buffer.from([0])])));
          state = 'sasl';
          return;
        }
        ctl.push(pgMessage('R', int32BE(0)));
        ready();
        state = 'ready';
        return;
      }

      const type = String.fromCharCode(buf[0]);
      const body = buf.subarray(5);

      if (state === 'password' && type === 'p') {
        if (opts.badPassword) {
          ctl.push(pgMessage('E', pgError('FATAL', '28P01', 'password authentication failed for user "bangzi"')));
          return;
        }
        if (auth === 'md5') {
          const expected =
            'md5' +
            nodeCrypto
              .createHash('md5')
              .update(
                nodeCrypto
                  .createHash('md5')
                  .update((opts.password || '') + (opts.user || 'bangzi'))
                  .digest('hex') + md5Salt.toString('binary'),
                'binary'
              )
              .digest('hex');
          const sent = body.toString('utf8').replace(/\0$/, '');
          if (sent !== expected) throw new Error('fake PostgreSQL server: md5 password mismatch, got ' + sent + ' want ' + expected);
        }
        ctl.push(pgMessage('R', int32BE(0)));
        ready();
        state = 'ready';
        return;
      }

      if (state === 'sasl' && type === 'p') {
        const mechanismEnd = body.indexOf(0);
        const clientFirst = body.subarray(mechanismEnd + 5).toString('utf8');
        const serverFirst = scram.first(clientFirst);
        ctl.push(pgMessage('R', Buffer.concat([int32BE(11), Buffer.from(serverFirst, 'utf8')])));
        state = 'saslContinue';
        return;
      }

      if (state === 'saslContinue' && type === 'p') {
        const serverFinal = scram.final(body.toString('utf8'));
        ctl.push(pgMessage('R', Buffer.concat([int32BE(12), Buffer.from(serverFinal, 'utf8')])));
        ctl.push(pgMessage('R', int32BE(0)));
        ready();
        state = 'ready';
        return;
      }

      if (state === 'ready' && type === 'Q') {
        const columns = opts.columns || ['?column?'];
        const rows = opts.rows || [['1']];
        ctl.push(pgMessage('T', pgRowDescription(columns)));
        for (const row of rows) ctl.push(pgMessage('D', pgDataRow(row)));
        ctl.push(pgMessage('C', cstring('SELECT ' + rows.length)));
        ctl.push(pgMessage('Z', Buffer.from('I')));
        return;
      }

      throw new Error('fake PostgreSQL server: unexpected message "' + type + '" in state ' + state);
    });
  };
}

// ---------------------------------------------------------------- Redis ----

function respSimple(text) {
  return Buffer.from('+' + text + '\r\n', 'utf8');
}

function respError(text) {
  return Buffer.from('-' + text + '\r\n', 'utf8');
}

function respBulk(text) {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from('$' + bytes.length + '\r\n', 'utf8'), bytes, Buffer.from('\r\n', 'utf8')]);
}

function respInteger(value) {
  return Buffer.from(':' + value + '\r\n', 'utf8');
}

function parseRespCommand(buf) {
  const text = buf.toString('utf8');
  const parts = text.split('\r\n');
  const args = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].charAt(0) === '$' && parts[i + 1] !== undefined) {
      args.push(parts[i + 1]);
      i++;
    }
  }
  return args;
}

function redisServer(options) {
  const opts = options || {};
  return function (ctl) {
    ctl.onWrite((buf) => {
      const args = parseRespCommand(buf);
      const name = String(args[0] || '').toUpperCase();

      if (name === 'AUTH') {
        if (opts.badPassword) {
          ctl.push(respError('WRONGPASS invalid username-password pair or user is disabled.'));
          return;
        }
        ctl.push(respSimple('OK'));
        return;
      }
      if (name === 'SELECT') {
        ctl.push(respSimple('OK'));
        return;
      }
      if (name === 'PING') {
        ctl.push(respSimple('PONG'));
        return;
      }
      if (name === 'GET') {
        ctl.push(opts.reply === undefined ? respBulk('healthy') : opts.reply);
        return;
      }
      if (name === 'EXISTS') {
        ctl.push(respInteger(opts.exists === undefined ? 1 : opts.exists));
        return;
      }
      ctl.push(respError('ERR unknown command ' + name));
    });
  };
}

// -------------------------------------------------------------- MongoDB ----

function bsonString(name, value) {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([Buffer.from([0x02]), cstring(name), int32LE(bytes.length + 1), bytes, Buffer.from([0])]);
}

function bsonInt32(name, value) {
  return Buffer.concat([Buffer.from([0x10]), cstring(name), int32LE(value)]);
}

function bsonDouble(name, value) {
  const buf = Buffer.alloc(8);
  buf.writeDoubleLE(value);
  return Buffer.concat([Buffer.from([0x01]), cstring(name), buf]);
}

function bsonBinary(name, bytes) {
  return Buffer.concat([Buffer.from([0x05]), cstring(name), int32LE(bytes.length), Buffer.from([0]), bytes]);
}

function bsonBool(name, value) {
  return Buffer.concat([Buffer.from([0x08]), cstring(name), Buffer.from([value ? 1 : 0])]);
}

function bsonDocument(elements) {
  const body = Buffer.concat(elements);
  return Buffer.concat([int32LE(body.length + 5), body, Buffer.from([0])]);
}

function decodeBsonValue(buf, offset, type) {
  if (type === 0x01) return { value: buf.readDoubleLE(offset), next: offset + 8 };
  if (type === 0x02) {
    const length = buf.readInt32LE(offset);
    return { value: buf.toString('utf8', offset + 4, offset + 4 + length - 1), next: offset + 4 + length };
  }
  if (type === 0x03 || type === 0x04) {
    const nested = decodeBson(buf, offset);
    return { value: nested.doc, next: nested.next };
  }
  if (type === 0x05) {
    const length = buf.readInt32LE(offset);
    return { value: buf.subarray(offset + 5, offset + 5 + length), next: offset + 5 + length };
  }
  if (type === 0x08) return { value: buf[offset] === 1, next: offset + 1 };
  if (type === 0x0a) return { value: null, next: offset };
  if (type === 0x10) return { value: buf.readInt32LE(offset), next: offset + 4 };
  if (type === 0x12) return { value: Number(buf.readBigInt64LE(offset)), next: offset + 8 };
  throw new Error('test BSON decoder: unsupported type 0x' + type.toString(16));
}

function decodeBson(buf, start) {
  const length = buf.readInt32LE(start);
  const end = start + length;
  const doc = {};
  let offset = start + 4;
  while (offset < end - 1) {
    const type = buf[offset];
    offset++;
    let nameEnd = offset;
    while (buf[nameEnd] !== 0) nameEnd++;
    const name = buf.toString('utf8', offset, nameEnd);
    const field = decodeBsonValue(buf, nameEnd + 1, type);
    doc[name] = field.value;
    offset = field.next;
  }
  return { doc: doc, next: end };
}

function opMsg(document, responseTo) {
  const body = Buffer.concat([int32LE(0), Buffer.from([0]), document]);
  return Buffer.concat([int32LE(body.length + 16), int32LE(1), int32LE(responseTo || 0), int32LE(2013), body]);
}

function mongoServer(options) {
  const opts = options || {};
  const scram = opts.password !== undefined ? scramServer(opts.password) : null;
  let conversationId = 7;

  return function (ctl) {
    // Where this connection stands in the SCRAM conversation.
    let finalSeen = false;
    let closed = false;
    ctl.onWrite((buf) => {
      const total = buf.readInt32LE(0);
      const requestId = buf.readInt32LE(4);
      const doc = decodeBson(buf.subarray(16, total), 5).doc;
      const command = Object.keys(doc)[0];

      if (command === 'hello') {
        ctl.push(
          opMsg(
            bsonDocument([
              bsonDouble('ok', 1),
              bsonBool('isWritablePrimary', true),
              bsonInt32('maxWireVersion', 21),
              bsonInt32('minWireVersion', 0),
            ]),
            requestId
          )
        );
        return;
      }

      if (command === 'saslStart') {
        if (opts.badPassword) {
          ctl.push(
            opMsg(
              bsonDocument([bsonDouble('ok', 0), bsonString('errmsg', 'Authentication failed.'), bsonInt32('code', 18)]),
              requestId
            )
          );
          return;
        }
        const clientFirst = doc.payload.toString('utf8');
        const serverFirst = scram.first(clientFirst);
        ctl.push(
          opMsg(
            bsonDocument([
              bsonDouble('ok', 1),
              bsonInt32('conversationId', conversationId),
              bsonBool('done', false),
              bsonBinary('payload', Buffer.from(serverFirst, 'utf8')),
            ]),
            requestId
          )
        );
        return;
      }

      if (command === 'saslContinue') {
        // A real mongod answers the client-final message with the server
        // signature and done:false, then closes the conversation on the next
        // saslContinue regardless of what it carries. It only ever sends `v=`
        // once, so a plugin that re-sends the client-final or checks the wrong
        // frame loses the signature. Answering done:true on the first frame let
        // such a plugin pass.
        if (!finalSeen) {
          finalSeen = true;
          const serverFinal = scram.final(doc.payload.toString('utf8'));
          ctl.push(
            opMsg(
              bsonDocument([
                bsonDouble('ok', 1),
                bsonInt32('conversationId', conversationId),
                bsonBool('done', false),
                bsonBinary('payload', Buffer.from(serverFinal, 'utf8')),
              ]),
              requestId
            )
          );
          return;
        }
        if (!closed) {
          closed = true;
          ctl.push(
            opMsg(
              bsonDocument([
                bsonDouble('ok', 1),
                bsonInt32('conversationId', conversationId),
                bsonBool('done', true),
                bsonBinary('payload', Buffer.alloc(0)),
              ]),
              requestId
            )
          );
          return;
        }
        ctl.push(
          opMsg(
            bsonDocument([
              bsonDouble('ok', 0),
              bsonString('errmsg', 'Invalid SCRAM payload.'),
              bsonInt32('code', 17),
            ]),
            requestId
          )
        );
        return;
      }

      if (command === 'ping') {
        ctl.push(opMsg(bsonDocument([bsonDouble('ok', 1)]), requestId));
        return;
      }

      ctl.push(
        opMsg(bsonDocument([bsonDouble('ok', 0), bsonString('errmsg', 'no such command: ' + command)]), requestId)
      );
    });
  };
}

module.exports = {
  mysqlServer,
  pgServer,
  redisServer,
  mongoServer,
  scramServer,
  parseRespCommand,
  mysqlGreeting,
};
