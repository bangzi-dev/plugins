// MySQL / MariaDB check plugin.
//
// Implements the parts of the client/server protocol a monitor needs, on top of
// the handle returned by host.net.connect: handshake parsing, authentication
// (mysql_native_password and the caching_sha2_password fast path), COM_QUERY and
// text result sets. Binary helpers are duplicated on purpose — every plugin
// package has to be a self-contained single file.

const DEFAULT_PORT = 3306;
const MAX_ROWS_LIMIT = 1000;

// Only the capabilities this plugin actually implements are advertised.
const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA = 0x00200000;

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const HEX_ALPHABET = '0123456789abcdef';

function b64Decode(text) {
  const out = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === '=' || c === '\n' || c === '\r') continue;
    const index = B64_ALPHABET.indexOf(c);
    if (index < 0) continue;
    acc = (acc << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  return out;
}

function b64Encode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : undefined;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : undefined;
    out += B64_ALPHABET.charAt(b0 >> 2);
    out += B64_ALPHABET.charAt(((b0 & 3) << 4) | ((b1 === undefined ? 0 : b1) >> 4));
    out += b1 === undefined ? '=' : B64_ALPHABET.charAt(((b1 & 15) << 2) | ((b2 === undefined ? 0 : b2) >> 6));
    out += b2 === undefined ? '=' : B64_ALPHABET.charAt(b2 & 63);
  }
  return out;
}

function utf8Encode(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      i++;
      const cp = 0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return out;
}

function utf8Decode(bytes) {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i++];
    if (b < 0x80) {
      out += String.fromCharCode(b);
    } else if (b < 0xe0) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i++] & 0x3f));
    } else if (b < 0xf0) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
    } else {
      const cp = ((b & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
      const shifted = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (shifted >> 10), 0xdc00 + (shifted & 0x3ff));
    }
  }
  return out;
}

// host.crypto hashes byte strings, so binary data becomes one code unit per byte.
function byteString(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function hexDecode(hex) {
  const out = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.substr(i, 2), 16));
  return out;
}

function hexEncode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_ALPHABET.charAt(bytes[i] >> 4) + HEX_ALPHABET.charAt(bytes[i] & 15);
  return out;
}

function xorBytes(a, b) {
  const out = [];
  for (let i = 0; i < a.length; i++) out.push(a[i] ^ (i < b.length ? b[i] : 0));
  return out;
}

function sha1Bytes(value) {
  return hexDecode(host.crypto.sha1(value, 'hex'));
}

function sha256Bytes(value) {
  return hexDecode(host.crypto.sha256(value, 'hex'));
}

function createReader(conn) {
  let buffer = [];
  let offset = 0;
  let eof = false;

  function fill(n) {
    while (buffer.length - offset < n && !eof) {
      const chunk = conn.read(n - (buffer.length - offset));
      if (chunk === null || chunk === undefined) {
        eof = true;
        break;
      }
      const bytes = b64Decode(chunk);
      if (bytes.length === 0) {
        eof = true;
        break;
      }
      buffer = buffer.slice(offset).concat(bytes);
      offset = 0;
    }
    return buffer.length - offset >= n;
  }

  return {
    readExact: function (n) {
      if (n === 0) return [];
      if (!fill(n)) return null;
      const out = buffer.slice(offset, offset + n);
      offset += n;
      if (offset === buffer.length) {
        buffer = [];
        offset = 0;
      }
      return out;
    },
  };
}

function parseTarget(target, defaultPort) {
  let text = String(target || '').trim();
  const scheme = text.indexOf('://');
  if (scheme >= 0) text = text.slice(scheme + 3);
  const slash = text.indexOf('/');
  if (slash >= 0) text = text.slice(0, slash);
  const at = text.lastIndexOf('@');
  if (at >= 0) text = text.slice(at + 1);

  let host = text;
  let port = defaultPort;
  if (text.charAt(0) === '[') {
    const end = text.indexOf(']');
    if (end < 0) throw new Error('malformed IPv6 target: ' + target);
    host = text.slice(1, end);
    if (text.charAt(end + 1) === ':') port = parseInt(text.slice(end + 2), 10);
  } else {
    const colon = text.lastIndexOf(':');
    if (colon >= 0) {
      host = text.slice(0, colon);
      port = parseInt(text.slice(colon + 1), 10);
    }
  }
  if (!host) throw new Error('target host is empty');
  if (!(port > 0 && port < 65536)) throw new Error('invalid target port in "' + target + '"');
  return { host: host, port: port };
}

function readUint32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function pushUint32(out, value) {
  out.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function pushNulString(out, text) {
  const bytes = utf8Encode(text);
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
  out.push(0);
}

function readLenEncInt(bytes, offset) {
  const first = bytes[offset];
  if (first < 0xfb) return { value: first, next: offset + 1 };
  if (first === 0xfb) return { value: null, next: offset + 1 };
  if (first === 0xfc) return { value: bytes[offset + 1] | (bytes[offset + 2] << 8), next: offset + 3 };
  if (first === 0xfd) {
    return { value: bytes[offset + 1] | (bytes[offset + 2] << 8) | (bytes[offset + 3] << 16), next: offset + 4 };
  }
  // 0xfe carries 8 bytes; the low 32 bits are enough for anything we read.
  return { value: readUint32(bytes, offset + 1), next: offset + 9 };
}

function readLenEncString(bytes, offset) {
  const len = readLenEncInt(bytes, offset);
  const start = len.next;
  return { value: utf8Decode(bytes.slice(start, start + len.value)), next: start + len.value };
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
  conn.write(b64Encode(frame));
}

function parseErrorPacket(payload) {
  const code = payload[1] | (payload[2] << 8);
  let offset = 3;
  let state = '';
  if (payload[offset] === 0x23) {
    state = utf8Decode(payload.slice(offset + 1, offset + 6));
    offset += 6;
  }
  return code + (state ? ' (' + state + ')' : '') + ' ' + utf8Decode(payload.slice(offset));
}

function parseGreeting(payload) {
  if (payload[0] !== 10) throw new Error('unsupported MySQL protocol version ' + payload[0]);

  let offset = 1;
  let end = offset;
  while (end < payload.length && payload[end] !== 0) end++;
  const serverVersion = utf8Decode(payload.slice(offset, end));
  offset = end + 1;

  const connectionId = readUint32(payload, offset);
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
      authPlugin = utf8Decode(payload.slice(offset, nameEnd));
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
    const stage1 = sha1Bytes(byteString(utf8Encode(password)));
    const stage2 = sha1Bytes(byteString(stage1));
    return xorBytes(stage1, sha1Bytes(byteString(salt.concat(stage2))));
  }
  if (plugin === 'caching_sha2_password') {
    const first = sha256Bytes(byteString(utf8Encode(password)));
    const second = sha256Bytes(byteString(first));
    return xorBytes(first, sha256Bytes(byteString(second.concat(salt))));
  }
  return null;
}

function buildHandshakeResponse(options) {
  const out = [];
  pushUint32(out, options.capabilities);
  pushUint32(out, 0x01000000); // max packet size, 16 MiB
  out.push(45); // utf8mb4_general_ci
  for (let i = 0; i < 23; i++) out.push(0);
  pushNulString(out, options.username);

  const response = options.authResponse;
  if (options.capabilities & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA) {
    out.push(response.length);
  } else if (options.capabilities & CLIENT_SECURE_CONNECTION) {
    out.push(response.length);
  }
  for (let i = 0; i < response.length; i++) out.push(response[i]);

  if (options.capabilities & CLIENT_CONNECT_WITH_DB) pushNulString(out, options.database);
  if (options.capabilities & CLIENT_PLUGIN_AUTH) pushNulString(out, options.authPlugin);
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
      plugin = utf8Decode(payload.slice(offset, nameEnd));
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
  const payload = [0x03].concat(utf8Encode(sql));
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
      row.push(utf8Decode(body.slice(offset, offset + field.value)));
      offset += field.value;
    }
    rows.push(row);
    if (rows.length > maxRows) {
      throw new Error('query returned more than ' + maxRows + ' rows; use an aggregate or LIMIT query');
    }
  }
  return { columns: columns, rows: rows };
}

function compare(actual, operator, expected) {
  const text = actual === null || actual === undefined ? '' : String(actual);
  switch (operator) {
    case 'eq':
      return text === expected;
    case 'ne':
      return text !== expected;
    case 'contains':
      return text.indexOf(expected) >= 0;
    case 'notEmpty':
      return text !== '';
    case 'empty':
      return text === '';
    default:
      break;
  }
  const left = Number(text);
  const right = Number(expected);
  if (isNaN(left) || isNaN(right)) {
    throw new Error('operator "' + operator + '" needs numeric values, got "' + text + '" and "' + expected + '"');
  }
  if (operator === 'gt') return left > right;
  if (operator === 'gte') return left >= right;
  if (operator === 'lt') return left < right;
  if (operator === 'lte') return left <= right;
  throw new Error('unknown comparison operator "' + operator + '"');
}

function evaluateAssertion(config, result) {
  if (result.rows.length === 0) return { ok: false, detail: 'query returned no rows' };

  const row = result.rows[0];
  let index = 0;
  const wanted = config.expectColumn === undefined || config.expectColumn === '' ? '0' : String(config.expectColumn);
  if (String(Number(wanted)) === wanted) {
    index = Number(wanted);
  } else {
    index = result.columns.indexOf(wanted);
    if (index < 0) {
      return { ok: false, detail: 'column "' + wanted + '" not in result (' + result.columns.join(', ') + ')' };
    }
  }
  if (index >= row.length) return { ok: false, detail: 'column index ' + index + ' is out of range' };

  const operator = config.expectOperator ? String(config.expectOperator) : 'eq';
  const expected = config.expectValue === undefined || config.expectValue === null ? '' : String(config.expectValue);
  const actual = row[index];
  const ok = compare(actual, operator, expected);
  const shown = actual === null || actual === undefined ? 'NULL' : String(actual);
  return {
    ok: ok,
    detail: 'column ' + wanted + ' = ' + shown + ' (expected ' + operator + ' ' + (expected === '' ? '""' : expected) + ')',
  };
}

function check(ctx) {
  const started = host.util.now();
  const config = (ctx && ctx.config) || {};
  const target = parseTarget(ctx.target, DEFAULT_PORT);
  const timeoutMs = Math.min(ctx.timeoutMs || 10000, 30000);
  const mode = config.mode === 'assert' ? 'assert' : 'liveness';
  const maxRows = Math.min(Number(config.maxRows) || 10, MAX_ROWS_LIMIT);

  if (!config.username) throw new Error('check-mysql: username is required');
  if (mode === 'assert' && !config.query) throw new Error('check-mysql: query is required in assert mode');

  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs, tls: !!config.tls });
  try {
    const reader = createReader(conn);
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

    const verdict = evaluateAssertion(config, result);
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
