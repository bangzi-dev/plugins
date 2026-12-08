// MySQL / MariaDB check plugin.
//
// Implements the parts of the client/server protocol a monitor needs, on top of
// the handle returned by host.net.connect: handshake parsing, authentication
// (mysql_native_password and the caching_sha2_password fast path), COM_QUERY and
// text result sets. Byte, reader and assertion helpers come from
// @bangzi-dev/plugin-runtime, which scripts/build.js inlines into index.js.

const rt = require('@bangzi-dev/plugin-runtime');

const DEFAULT_PORT = 3306;

// Only the capabilities this plugin actually implements are advertised.
const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA = 0x00200000;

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

function buildHandshakeResponse(options) {
  const out = [];
  rt.pushUint32LE(out, options.capabilities);
  rt.pushUint32LE(out, 0x01000000); // max packet size, 16 MiB
  out.push(45); // utf8mb4_general_ci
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

function authenticate(conn, reader, greeting, config) {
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

  let seq = 1;
  writePacket(
    conn,
    seq++,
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

    if (head === 0x00) return { degraded: false };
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
        // Full auth needs an RSA-encrypted password, which the sandbox cannot do.
        return { degraded: true, plugin: plugin };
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

  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs, tls: !!config.tls });
  try {
    const reader = rt.createReader(conn);
    const greetingPacket = readPacket(reader);
    if (!greetingPacket) throw new Error('no MySQL handshake received');
    const greeting = parseGreeting(greetingPacket.payload);

    const auth = authenticate(conn, reader, greeting, config);
    if (auth.degraded) {
      return {
        ok: true,
        latencyMs: host.util.now() - started,
        message:
          'degraded: server asked for ' +
          auth.plugin +
          ' full authentication, which needs an RSA-encrypted password the sandbox cannot produce; handshake-level liveness only (server ' +
          greeting.serverVersion +
          ')',
      };
    }

    const sql = mode === 'assert' ? String(config.query) : 'SELECT 1';
    const result = runQuery(conn, reader, sql, maxRows);

    if (mode === 'liveness') {
      return {
        ok: true,
        latencyMs: host.util.now() - started,
        message: 'authenticated to ' + greeting.serverVersion + ' and ran SELECT 1',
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
