// PostgreSQL check plugin.
//
// Speaks the version 3 frontend/backend protocol over host.net.connect: startup
// message, cleartext / MD5 / SCRAM-SHA-256 authentication and the simple query
// protocol. MD5 is implemented here in plain JS because the host only exposes
// SHA-1, SHA-256 and HMAC-SHA256. Binary helpers are duplicated on purpose —
// every plugin package has to be a self-contained single file.

const DEFAULT_PORT = 5432;
const MAX_ROWS_LIMIT = 1000;
const MAX_SCRAM_ITERATIONS = 100000;
const PROTOCOL_VERSION = 196608; // 3.0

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

function hmacBytes(key, message) {
  return hexDecode(host.crypto.hmacSha256(byteString(key), byteString(message), 'hex'));
}

function sha256Bytes(value) {
  return hexDecode(host.crypto.sha256(value, 'hex'));
}

function rotl(x, c) {
  return (x << c) | (x >>> (32 - c));
}

// MD5 exists only for PostgreSQL's legacy md5 authentication method.
function md5Bytes(input) {
  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const constants = [];
  for (let i = 0; i < 64; i++) constants.push((Math.abs(Math.sin(i + 1)) * 4294967296) | 0);

  const message = input.slice();
  const bitLength = input.length * 8;
  message.push(0x80);
  while (message.length % 64 !== 56) message.push(0);
  for (let i = 0; i < 8; i++) {
    message.push(i < 4 ? Math.floor(bitLength / Math.pow(2, i * 8)) & 0xff : 0);
  }

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let block = 0; block < message.length; block += 64) {
    const words = [];
    for (let j = 0; j < 16; j++) {
      const at = block + j * 4;
      words.push(message[at] | (message[at + 1] << 8) | (message[at + 2] << 16) | (message[at + 3] << 24));
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const mixed = (f + a + constants[i] + words[g]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl(mixed, shifts[i])) | 0;
    }

    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }

  const words = [a0, b0, c0, d0];
  const out = [];
  for (let i = 0; i < words.length; i++) {
    for (let j = 0; j < 4; j++) out.push((words[i] >>> (j * 8)) & 0xff);
  }
  return out;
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

// PostgreSQL wire integers are big-endian, unlike the MySQL protocol.
function readInt32(bytes, offset) {
  return (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
}

function readUint32(bytes, offset) {
  return readInt32(bytes, offset) >>> 0;
}

function pushUint32(out, value) {
  out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function pushCString(out, text) {
  const bytes = utf8Encode(text);
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
  out.push(0);
}

function readMessage(reader) {
  const head = reader.readExact(5);
  if (!head) return null;
  const type = String.fromCharCode(head[0]);
  const length = ((head[1] << 24) >>> 0) + (head[2] << 16) + (head[3] << 8) + head[4];
  if (length < 4) throw new Error('malformed PostgreSQL message length ' + length);
  const body = reader.readExact(length - 4);
  if (!body) throw new Error('truncated PostgreSQL message "' + type + '"');
  return { type: type, body: body };
}

function sendMessage(conn, type, payload) {
  const out = [type.charCodeAt(0)];
  pushUint32(out, payload.length + 4);
  for (let i = 0; i < payload.length; i++) out.push(payload[i]);
  conn.write(b64Encode(out));
}

function sendStartup(conn, user, database) {
  const params = [];
  pushCString(params, 'user');
  pushCString(params, user);
  pushCString(params, 'database');
  pushCString(params, database);
  pushCString(params, 'client_encoding');
  pushCString(params, 'UTF8');
  pushCString(params, 'application_name');
  pushCString(params, 'bangzi');
  params.push(0);

  const out = [];
  pushUint32(out, params.length + 8);
  pushUint32(out, PROTOCOL_VERSION);
  for (let i = 0; i < params.length; i++) out.push(params[i]);
  conn.write(b64Encode(out));
}

function parseError(body) {
  let severity = '';
  let code = '';
  let message = '';
  let offset = 0;
  while (offset < body.length && body[offset] !== 0) {
    const field = String.fromCharCode(body[offset]);
    offset++;
    let end = offset;
    while (end < body.length && body[end] !== 0) end++;
    const value = utf8Decode(body.slice(offset, end));
    offset = end + 1;
    if (field === 'S') severity = value;
    else if (field === 'C') code = value;
    else if (field === 'M') message = value;
  }
  return (severity ? severity + ': ' : '') + message + (code ? ' (SQLSTATE ' + code + ')' : '');
}

function parseCStrings(bytes) {
  const out = [];
  let offset = 0;
  while (offset < bytes.length) {
    let end = offset;
    while (end < bytes.length && bytes[end] !== 0) end++;
    const value = utf8Decode(bytes.slice(offset, end));
    offset = end + 1;
    if (value === '') break;
    out.push(value);
  }
  return out;
}

function md5Password(password, user, salt) {
  const inner = hexEncode(md5Bytes(utf8Encode(password + user)));
  return 'md5' + hexEncode(md5Bytes(utf8Encode(inner).concat(salt)));
}

function makeNonce() {
  // The sandbox exposes no RNG; SCRAM only needs the nonce to be unique per
  // connection, so a timestamp mixed with Math.random is sufficient.
  const bytes = [];
  const seed = host.util.now();
  for (let i = 0; i < 24; i++) bytes.push((Math.floor(Math.random() * 256) ^ ((seed >>> (i % 24)) & 0xff)) & 0xff);
  return b64Encode(bytes).replace(/=+$/, '');
}

function parseScram(text) {
  const out = {};
  const parts = text.split(',');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0) out[parts[i].slice(0, eq)] = parts[i].slice(eq + 1);
  }
  return out;
}

function pbkdf2Sha256(password, salt, iterations) {
  // PBKDF2 with a single 32-byte block: U1 = HMAC(pw, salt || INT32BE(1)).
  let u = hmacBytes(password, salt.concat([0, 0, 0, 1]));
  const out = u.slice();
  for (let i = 1; i < iterations; i++) {
    u = hmacBytes(password, u);
    for (let j = 0; j < out.length; j++) out[j] ^= u[j];
  }
  return out;
}

function scramClientFinal(state, serverFirst, password) {
  const fields = parseScram(serverFirst);
  if (!fields.r || fields.r.indexOf(state.clientNonce) !== 0) throw new Error('SCRAM server nonce mismatch');
  if (!fields.s || !fields.i) throw new Error('SCRAM server-first message is incomplete');

  const iterations = parseInt(fields.i, 10);
  if (!(iterations > 0) || iterations > MAX_SCRAM_ITERATIONS) {
    throw new Error('unsupported SCRAM iteration count ' + fields.i);
  }

  const saltedPassword = pbkdf2Sha256(utf8Encode(password), b64Decode(fields.s), iterations);
  const clientKey = hmacBytes(saltedPassword, utf8Encode('Client Key'));
  const storedKey = sha256Bytes(byteString(clientKey));
  const withoutProof = 'c=biws,r=' + fields.r;
  const authMessage = state.clientFirstBare + ',' + serverFirst + ',' + withoutProof;
  const clientSignature = hmacBytes(storedKey, utf8Encode(authMessage));

  const serverKey = hmacBytes(saltedPassword, utf8Encode('Server Key'));
  state.serverSignature = hmacBytes(serverKey, utf8Encode(authMessage));
  return withoutProof + ',p=' + b64Encode(xorBytes(clientKey, clientSignature));
}

function authenticate(conn, reader, config) {
  const user = String(config.username);
  const database = config.database ? String(config.database) : 'postgres';
  const password = config.password ? String(config.password) : '';
  const scram = { clientNonce: '', clientFirstBare: '', serverSignature: null };

  sendStartup(conn, user, database);

  for (let round = 0; round < 12; round++) {
    const message = readMessage(reader);
    if (!message) throw new Error('connection closed during authentication');

    if (message.type === 'E') throw new Error('PostgreSQL error: ' + parseError(message.body));
    if (message.type === 'S' || message.type === 'K' || message.type === 'N') continue;
    // ReadyForQuery ends the startup phase; the query phase starts after it.
    if (message.type === 'Z') return;

    if (message.type !== 'R') throw new Error('unexpected PostgreSQL message "' + message.type + '" during authentication');

    const code = readInt32(message.body, 0);
    if (code === 0) continue; // AuthenticationOk, parameters and ReadyForQuery follow

    if (code === 3) {
      sendMessage(conn, 'p', utf8Encode(password).concat([0]));
      continue;
    }
    if (code === 5) {
      const salt = message.body.slice(4, 8);
      sendMessage(conn, 'p', utf8Encode(md5Password(password, user, salt)).concat([0]));
      continue;
    }
    if (code === 10) {
      const mechanisms = parseCStrings(message.body.slice(4));
      if (mechanisms.indexOf('SCRAM-SHA-256') < 0) {
        throw new Error('server offered no supported SASL mechanism (' + mechanisms.join(', ') + ')');
      }
      // The username was already sent in the startup packet and PostgreSQL
      // ignores the SASL one, so it is left empty like libpq does.
      scram.clientNonce = makeNonce();
      scram.clientFirstBare = 'n=,r=' + scram.clientNonce;
      const clientFirst = 'n,,' + scram.clientFirstBare;
      const payload = [];
      pushCString(payload, 'SCRAM-SHA-256');
      const clientFirstBytes = utf8Encode(clientFirst);
      pushUint32(payload, clientFirstBytes.length);
      for (let i = 0; i < clientFirstBytes.length; i++) payload.push(clientFirstBytes[i]);
      sendMessage(conn, 'p', payload);
      continue;
    }
    if (code === 11) {
      sendMessage(conn, 'p', utf8Encode(scramClientFinal(scram, utf8Decode(message.body.slice(4)), password)));
      continue;
    }
    if (code === 12) {
      const fields = parseScram(utf8Decode(message.body.slice(4)));
      const verifier = b64Decode(fields.v || '');
      if (hexEncode(verifier) !== hexEncode(scram.serverSignature || [])) {
        throw new Error('SCRAM server signature mismatch');
      }
      continue;
    }
    throw new Error('unsupported PostgreSQL authentication method ' + code);
  }
  throw new Error('PostgreSQL authentication did not converge');
}

function parseRowDescription(body) {
  const count = body[0] | (body[1] << 8);
  const names = [];
  let offset = 2;
  for (let i = 0; i < count; i++) {
    let end = offset;
    while (end < body.length && body[end] !== 0) end++;
    names.push(utf8Decode(body.slice(offset, end)));
    offset = end + 1 + 18; // table oid, column no, type oid, type size, type modifier, format
  }
  return names;
}

function parseDataRow(body) {
  const count = body[0] | (body[1] << 8);
  const row = [];
  let offset = 2;
  for (let i = 0; i < count; i++) {
    const length = readInt32(body, offset);
    offset += 4;
    if (length < 0) {
      row.push(null);
      continue;
    }
    row.push(utf8Decode(body.slice(offset, offset + length)));
    offset += length;
  }
  return row;
}

function runQuery(conn, reader, sql, maxRows) {
  sendMessage(conn, 'Q', utf8Encode(sql).concat([0]));

  let columns = [];
  const rows = [];
  let ready = false;

  for (let guard = 0; guard < 100000 && !ready; guard++) {
    const message = readMessage(reader);
    if (!message) throw new Error('connection closed during query');

    if (message.type === 'E') throw new Error('PostgreSQL error: ' + parseError(message.body));
    if (message.type === 'T') {
      columns = parseRowDescription(message.body);
      continue;
    }
    if (message.type === 'D') {
      rows.push(parseDataRow(message.body));
      if (rows.length > maxRows) {
        throw new Error('query returned more than ' + maxRows + ' rows; use an aggregate or LIMIT query');
      }
      continue;
    }
    if (message.type === 'Z') {
      ready = true;
      continue;
    }
    // Notices, parameter status and command tags carry no data we need.
  }

  if (!ready) throw new Error('query did not complete');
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

  if (!config.username) throw new Error('check-postgres: username is required');
  if (mode === 'assert' && !config.query) throw new Error('check-postgres: query is required in assert mode');

  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs, tls: !!config.tls });
  try {
    const reader = createReader(conn);
    authenticate(conn, reader, config);

    const sql = mode === 'assert' ? String(config.query) : 'SELECT 1';
    const result = runQuery(conn, reader, sql, maxRows);

    if (mode === 'liveness') {
      return {
        ok: true,
        latencyMs: host.util.now() - started,
        message: 'authenticated to ' + (config.database ? String(config.database) : 'postgres') + ' and ran SELECT 1',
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
