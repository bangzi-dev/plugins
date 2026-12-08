// MySQL / MariaDB check plugin.
//
// Implements the parts of the client/server protocol a monitor needs, on top of
// the handle returned by host.net.connect: handshake parsing, TLS negotiation,
// authentication (mysql_native_password, the caching_sha2_password fast path and
// its full authentication), COM_QUERY and text result sets. Byte, reader and
// assertion helpers come from @bangzi-dev/plugin-runtime, which scripts/build.js
// inlines into index.js.

const rt = require('@bangzi-dev/plugin-runtime');

const DEFAULT_PORT = 3306;

// Only the capabilities this plugin actually implements are advertised.
const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_SSL = 0x00000800;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA = 0x00200000;

const MAX_PACKET_SIZE = 0x01000000;
const UTF8MB4_GENERAL_CI = 45;

// Packet framing is little-endian, and the length header is only 24 bits wide.
function readLenEncInt(bytes, offset) {
  const first = bytes[offset];
  if (first < 0xfb) return { value: first, next: offset + 1 };
  if (first === 0xfb) return { value: null, next: offset + 1 };
  if (first === 0xfc) return { value: bytes[offset + 1] | (bytes[offset + 2] << 8), next: offset + 3 };
  if (first === 0xfd) {
    return { value: bytes[offset + 1] | (bytes[offset + 2] << 8) | (bytes[offset + 3] << 16), next: offset + 4 };
  }
  // 0xfe carries 8 bytes; the low 32 bits are enough for anything we read.
  return { value: rt.readUint32LE(bytes, offset + 1), next: offset + 9 };
}

function readLenEncString(bytes, offset) {
  const len = readLenEncInt(bytes, offset);
  const start = len.next;
  return { value: rt.utf8Decode(bytes.slice(start, start + len.value)), next: start + len.value };
}

function readPacket(reader) {
  const header = reader.readExact(4);
  if (!header) return null;
  const length = header[0] | (header[1] << 8) | (header[2] << 16);
  const payload = reader.readExact(length);
  if (!payload) throw new Error('truncated MySQL packet body');
  return { seq: header[3], payload: payload };
}

function writePacket(conn, seq, payload) {
  const frame = [payload.length & 0xff, (payload.length >> 8) & 0xff, (payload.length >> 16) & 0xff, seq & 0xff];
  for (let i = 0; i < payload.length; i++) frame.push(payload[i]);
  conn.write(rt.base64Encode(frame));
}

function parseErrorPacket(payload) {
  const code = payload[1] | (payload[2] << 8);
  let offset = 3;
  let state = '';
  if (payload[offset] === 0x23) {
    state = rt.utf8Decode(payload.slice(offset + 1, offset + 6));
    offset += 6;
  }
  return code + (state ? ' (' + state + ')' : '') + ' ' + rt.utf8Decode(payload.slice(offset));
}

function parseGreeting(payload) {
  if (payload[0] !== 10) throw new Error('unsupported MySQL protocol version ' + payload[0]);

  let offset = 1;
  let end = offset;
  while (end < payload.length && payload[end] !== 0) end++;
  const serverVersion = rt.utf8Decode(payload.slice(offset, end));
  offset = end + 1;

  const connectionId = rt.readUint32LE(payload, offset);
  offset += 4;

  const salt1 = payload.slice(offset, offset + 8);
  offset += 8;
  offset += 1; // filler

  const capabilitiesLower = payload[offset] | (payload[offset + 1] << 8);
  offset += 2;

  let capabilities = capabilitiesLower;
  let salt = salt1;
  let authPlugin = '';

  if (offset < payload.length) {
    offset += 1; // character set
    offset += 2; // status flags
    const capabilitiesUpper = (payload[offset] | (payload[offset + 1] << 8)) << 16;
    capabilities = (capabilitiesLower | capabilitiesUpper) >>> 0;
    offset += 2;
    const authDataLength = payload[offset];
    offset += 1;
    offset += 10; // reserved

    const salt2Length = Math.max(13, authDataLength - 8);
    const salt2 = payload.slice(offset, offset + salt2Length);
    offset += salt2Length;
    // auth-plugin-data-part-2 is NUL terminated; the salt is what precedes it.
    while (salt2.length > 0 && salt2[salt2.length - 1] === 0) salt2.pop();
    salt = salt1.concat(salt2);

    if (offset < payload.length) {
      let nameEnd = offset;
      while (nameEnd < payload.length && payload[nameEnd] !== 0) nameEnd++;
      authPlugin = rt.utf8Decode(payload.slice(offset, nameEnd));
    }
  }

  return {
    serverVersion: serverVersion,
    connectionId: connectionId,
    capabilities: capabilities,
    salt: salt,
    authPlugin: authPlugin,
  };
}

function authResponse(plugin, password, salt) {
  if (!password) return [];
  if (plugin === 'mysql_native_password') {
    const stage1 = rt.sha1Bytes(rt.byteString(rt.utf8Encode(password)));
    const stage2 = rt.sha1Bytes(rt.byteString(stage1));
    return rt.xorBytes(stage1, rt.sha1Bytes(rt.byteString(salt.concat(stage2))));
  }
  if (plugin === 'caching_sha2_password') {
    const first = rt.sha256Bytes(rt.byteString(rt.utf8Encode(password)));
    const second = rt.sha256Bytes(rt.byteString(first));
    return rt.xorBytes(first, rt.sha256Bytes(rt.byteString(second.concat(salt))));
  }
  return null;
}

// The SSLRequest packet is the first 32 bytes of the HandshakeResponse41 that
// follows: the capabilities with CLIENT_SSL set, the packet size, the charset and
// the reserved filler. The server sends no answer to it, which is exactly why the
// host cannot negotiate TLS at connect time for this protocol — the request bytes
// belong to MySQL, and the switch happens the moment they are written.
function buildSslRequest(capabilities) {
  const out = [];
  rt.pushUint32LE(out, capabilities | CLIENT_SSL);
  rt.pushUint32LE(out, MAX_PACKET_SIZE);
  out.push(UTF8MB4_GENERAL_CI);
  for (let i = 0; i < 23; i++) out.push(0);
  return out;
}

// Returns the sequence number the HandshakeResponse41 must carry, which is 2 once
// an SSLRequest has been read by the server, and the negotiated TLS state so the
// check message can say what it actually proved.
function negotiateTls(conn, capabilities, config, target) {
  const mode = config.tlsMode || 'off';
  if (mode === 'off') return { seq: 1, tls: null };
  // An older host has no in-band upgrade at all. Asking for it by name rather
  // than raising the declared range keeps the plaintext path working for
  // operators who have not updated bangzi yet, and fails with the one thing
  // they can act on.
  if (typeof conn.startTls !== 'function') {
    throw new Error(
      'check-mysql: tlsMode "' +
        mode +
        '" needs a TLS upgrade on an open connection, which this bangzi does not provide — upgrade to bangzi 1.2 or later, or set tlsMode to "off"'
    );
  }
  writePacket(conn, 1, buildSslRequest(capabilities));

  const options = {};
  if (mode === 'required') {
    // Encryption without authentication, the equivalent of mysql --ssl-mode=REQUIRED.
    // Stock MySQL 8 generates a certificate with no subjectAltName, so this is the
    // mode that works out of the box; the handshake reports verified: false.
    options.skipVerify = true;
  } else {
    // The host always checks the name it verifies against, so verify-ca cannot
    // mean "chain only" here — it behaves as verify-full, and a certificate with
    // no name matching the address fails. Documented rather than papered over.
    if (config.tlsRootCert) options.rootPem = rt.normalizePem(config.tlsRootCert);
    options.serverName = String(config.tlsServerName || target.host);
  }
  const info = conn.startTls(options);
  if (!info || !info.version) throw new Error('check-mysql: TLS upgrade reported no negotiated version');
  return { seq: 2, tls: info };
}

function buildHandshakeResponse(options) {
  const out = [];
  rt.pushUint32LE(out, options.capabilities);
  rt.pushUint32LE(out, MAX_PACKET_SIZE);
  out.push(UTF8MB4_GENERAL_CI);
  for (let i = 0; i < 23; i++) out.push(0);
  rt.pushCString(out, options.username);

  const response = options.authResponse;
  if (options.capabilities & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA) {
    out.push(response.length);
  } else if (options.capabilities & CLIENT_SECURE_CONNECTION) {
    out.push(response.length);
  }
  for (let i = 0; i < response.length; i++) out.push(response[i]);

  if (options.capabilities & CLIENT_CONNECT_WITH_DB) rt.pushCString(out, options.database);
  if (options.capabilities & CLIENT_PLUGIN_AUTH) rt.pushCString(out, options.authPlugin);
  return out;
}

// caching_sha2_password full authentication. The server asks for it when its
// cache does not hold the password hash, and it accepts the password over an
// encrypted channel only: cleartext once TLS is up, otherwise RSA-OAEP/SHA-1
// under the public key the server hands out mid-conversation. Every byte of that
// exchange is MySQL's, so the plugin frames it and the host supplies only the
// cipher.
function requestFullAuth(conn, reader, packet, salt, config, secure) {
  if (secure) {
    writePacket(conn, packet.seq + 1, rt.utf8Encode(String(config.password || '')).concat([0]));
    return;
  }
  if (typeof host.crypto.rsaEncrypt !== 'function') {
    throw new Error(
      'caching_sha2_password needs full authentication: this server would not accept the fast path, and this ' +
        'bangzi version has no host.crypto.rsaEncrypt — upgrade bangzi to 1.2 or later, or use a ' +
        'mysql_native_password account'
    );
  }
  writePacket(conn, packet.seq + 1, [0x02]); // send the server's RSA public key

  const answer = readPacket(reader);
  if (!answer) throw new Error('connection closed while requesting the RSA public key');
  if (answer.payload[0] === 0xff) throw new Error('MySQL error: ' + parseErrorPacket(answer.payload));
  if (answer.payload[0] !== 0x01) {
    throw new Error('unexpected MySQL packet 0x' + answer.payload[0].toString(16) + ' in answer to the public key request');
  }
  // A server started without an auto-generated key pair, or one configured with
  // --sha256-auto-generated-server-key-pair=OFF, has no key to give.
  const publicKey = rt.utf8Decode(answer.payload.slice(1));
  if (publicKey.indexOf('-----BEGIN') !== 0) {
    throw new Error(
      'server sent no RSA public key for caching_sha2_password full authentication — generate one on the server, ' +
        'or reach it over TLS (tlsMode: "required")'
    );
  }
  const masked = rt.xorCyclic(rt.utf8Encode(String(config.password || '')).concat([0]), salt);
  writePacket(conn, answer.seq + 1, rt.rsaEncrypt(publicKey, masked, 'sha1'));
}

function authenticate(conn, reader, greeting, config, target) {
  let plugin = greeting.authPlugin || 'mysql_native_password';
  let salt = greeting.salt;
  let response = authResponse(plugin, config.password, salt);
  if (response === null) throw new Error('server requested unsupported auth plugin "' + plugin + '"');

  let capabilities =
    CLIENT_LONG_PASSWORD |
    CLIENT_LONG_FLAG |
    CLIENT_PROTOCOL_41 |
    CLIENT_TRANSACTIONS |
    CLIENT_SECURE_CONNECTION |
    CLIENT_PLUGIN_AUTH |
    CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA;
  if (config.database) capabilities |= CLIENT_CONNECT_WITH_DB;

  const negotiated = negotiateTls(conn, capabilities, config, target);
  const secure = !!negotiated.tls;
  if (secure) capabilities |= CLIENT_SSL;

  writePacket(
    conn,
    negotiated.seq,
    buildHandshakeResponse({
      capabilities: capabilities,
      username: String(config.username),
      authResponse: response,
      database: config.database ? String(config.database) : '',
      authPlugin: plugin,
    })
  );

  for (let round = 0; round < 8; round++) {
    const packet = readPacket(reader);
    if (!packet) throw new Error('connection closed during authentication');
    const payload = packet.payload;
    const head = payload[0];

    if (head === 0x00) return { tls: negotiated.tls, plugin: plugin };
    if (head === 0xff) throw new Error('MySQL error: ' + parseErrorPacket(payload));
    if (head === 0xfe) {
      // Auth switch: the server asks for a different plugin, usually with a new salt.
      let offset = 1;
      let nameEnd = offset;
      while (nameEnd < payload.length && payload[nameEnd] !== 0) nameEnd++;
      plugin = rt.utf8Decode(payload.slice(offset, nameEnd));
      const switched = payload.slice(nameEnd + 1);
      while (switched.length > 0 && switched[switched.length - 1] === 0) switched.pop();
      salt = switched;
      response = authResponse(plugin, config.password, salt);
      if (response === null) throw new Error('server requested unsupported auth plugin "' + plugin + '"');
      writePacket(conn, packet.seq + 1, response);
      continue;
    }
    if (head === 0x01) {
      if (payload[1] === 0x03) continue; // caching_sha2 fast path succeeded, an OK packet follows
      if (payload[1] === 0x04) {
        requestFullAuth(conn, reader, packet, salt, config, secure);
        continue;
      }
      throw new Error('unexpected MySQL auth data 0x' + payload[1].toString(16));
    }
    throw new Error('unexpected MySQL packet 0x' + head.toString(16) + ' during authentication');
  }
  throw new Error('MySQL authentication did not converge');
}

function parseColumnName(payload) {
  // catalog, schema, table, org_table, name
  let offset = 0;
  for (let i = 0; i < 4; i++) offset = readLenEncString(payload, offset).next;
  return readLenEncString(payload, offset).value;
}

function runQuery(conn, reader, sql, maxRows) {
  const payload = [0x03].concat(rt.utf8Encode(sql));
  writePacket(conn, 0, payload);

  const first = readPacket(reader);
  if (!first) throw new Error('no response to query');
  const head = first.payload[0];
  if (head === 0xff) throw new Error('MySQL error: ' + parseErrorPacket(first.payload));
  if (head === 0x00) return { columns: [], rows: [] };

  const columnCount = readLenEncInt(first.payload, 0).value;
  const columns = [];
  for (let i = 0; i < columnCount; i++) {
    const column = readPacket(reader);
    if (!column) throw new Error('truncated column definition');
    columns.push(parseColumnName(column.payload));
  }

  // CLIENT_DEPRECATE_EOF is deliberately not requested, so an EOF packet closes the header.
  const afterColumns = readPacket(reader);
  if (!afterColumns) throw new Error('truncated result set header');
  if (afterColumns.payload[0] === 0xff) throw new Error('MySQL error: ' + parseErrorPacket(afterColumns.payload));

  const rows = [];
  for (;;) {
    const packet = readPacket(reader);
    if (!packet) throw new Error('truncated result set');
    const body = packet.payload;
    if (body[0] === 0xff) throw new Error('MySQL error: ' + parseErrorPacket(body));
    if (body[0] === 0xfe && body.length < 9) break;

    const row = [];
    let offset = 0;
    for (let c = 0; c < columnCount; c++) {
      if (body[offset] === 0xfb) {
        row.push(null);
        offset++;
        continue;
      }
      const field = readLenEncInt(body, offset);
      offset = field.next;
      row.push(rt.utf8Decode(body.slice(offset, offset + field.value)));
      offset += field.value;
    }
    rows.push(row);
    if (rows.length > maxRows) {
      throw new Error('query returned more than ' + maxRows + ' rows; use an aggregate or LIMIT query');
    }
  }
  return { columns: columns, rows: rows };
}

function check(ctx) {
  const started = host.util.now();
  const config = (ctx && ctx.config) || {};
  const target = rt.parseTarget(ctx.target, DEFAULT_PORT);
  const timeoutMs = rt.clampTimeoutMs(ctx);
  const mode = config.mode === 'assert' ? 'assert' : 'liveness';
  const maxRows = Math.min(Number(config.maxRows) || 10, rt.MAX_ROWS_LIMIT);

  if (!config.username) throw new Error('check-mysql: username is required');
  if (mode === 'assert' && !config.query) throw new Error('check-mysql: query is required in assert mode');

  // Always plain at dial: MySQL switches to TLS in band, after this plugin has
  // written the SSLRequest the host would have to invent.
  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs });
  try {
    const reader = rt.createReader(conn);
    const greetingPacket = readPacket(reader);
    if (!greetingPacket) throw new Error('no MySQL handshake received');
    const greeting = parseGreeting(greetingPacket.payload);

    const auth = authenticate(conn, reader, greeting, config, target);
    const overTls = auth.tls ? ' over ' + auth.tls.version + (auth.tls.verified ? '' : ' (certificate not verified)') : '';

    const sql = mode === 'assert' ? String(config.query) : 'SELECT 1';
    const result = runQuery(conn, reader, sql, maxRows);

    if (mode === 'liveness') {
      return {
        ok: true,
        latencyMs: host.util.now() - started,
        message: 'authenticated to ' + greeting.serverVersion + ' and ran SELECT 1' + overTls,
      };
    }

    const verdict = rt.evaluateAssertion(config, result);
    return {
      ok: verdict.ok,
      latencyMs: host.util.now() - started,
      message: (verdict.ok ? 'assertion passed: ' : 'assertion failed: ') + verdict.detail,
    };
  } finally {
    conn.close();
  }
}

module.exports = { check: check };
