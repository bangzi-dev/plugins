// MongoDB check plugin.
//
// Speaks OP_MSG (opcode 2013) with hand-rolled BSON over host.net.connect:
// `hello` handshake, optional SCRAM-SHA-256 authentication and a `ping`
// command. Binary helpers are duplicated on purpose — every plugin package has
// to be a self-contained single file.

const DEFAULT_PORT = 27017;
const OP_MSG = 2013;
const MAX_SCRAM_ITERATIONS = 100000;
const MAX_MESSAGE_BYTES = 1024 * 1024;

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

function readInt32(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24);
}

function readUint32(bytes, offset) {
  return readInt32(bytes, offset) >>> 0;
}

function readInt64(bytes, offset) {
  return readInt32(bytes, offset + 4) * 4294967296 + readUint32(bytes, offset);
}

function readDouble(bytes, offset) {
  const low = readUint32(bytes, offset);
  const high = readUint32(bytes, offset + 4);
  const sign = high & 0x80000000 ? -1 : 1;
  const exponent = (high >>> 20) & 0x7ff;
  const mantissa = (high & 0xfffff) * 4294967296 + low;
  if (exponent === 0) return sign * mantissa * Math.pow(2, -1074);
  if (exponent === 0x7ff) return mantissa ? NaN : sign * Infinity;
  return sign * (mantissa + 4503599627370496) * Math.pow(2, exponent - 1075);
}

function int32le(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function cstring(name) {
  return utf8Encode(name).concat([0]);
}

function bsonInt32(name, value) {
  return [0x10].concat(cstring(name)).concat(int32le(value));
}

function bsonString(name, value) {
  const bytes = utf8Encode(value);
  return [0x02].concat(cstring(name)).concat(int32le(bytes.length + 1)).concat(bytes).concat([0]);
}

function bsonBinary(name, subtype, bytes) {
  return [0x05].concat(cstring(name)).concat(int32le(bytes.length)).concat([subtype]).concat(bytes);
}

function bsonDocument(elements) {
  let body = [];
  for (let i = 0; i < elements.length; i++) body = body.concat(elements[i]);
  return int32le(body.length + 5).concat(body).concat([0]);
}

function decodeBsonValue(bytes, offset, type) {
  if (type === 0x01) return { value: readDouble(bytes, offset), next: offset + 8 };
  if (type === 0x02 || type === 0x0d || type === 0x0e) {
    const length = readInt32(bytes, offset);
    return { value: utf8Decode(bytes.slice(offset + 4, offset + 4 + length - 1)), next: offset + 4 + length };
  }
  if (type === 0x03) {
    const nested = decodeDocument(bytes, offset);
    return { value: nested.doc, next: nested.next };
  }
  if (type === 0x04) {
    const nested = decodeDocument(bytes, offset);
    const items = [];
    const keys = Object.keys(nested.doc);
    for (let i = 0; i < keys.length; i++) items.push(nested.doc[keys[i]]);
    return { value: items, next: nested.next };
  }
  if (type === 0x05) {
    const length = readInt32(bytes, offset);
    return { value: { subtype: bytes[offset + 4], bytes: bytes.slice(offset + 5, offset + 5 + length) }, next: offset + 5 + length };
  }
  if (type === 0x06 || type === 0x0a || type === 0xff || type === 0x7f) return { value: null, next: offset };
  if (type === 0x07) return { value: hexEncode(bytes.slice(offset, offset + 12)), next: offset + 12 };
  if (type === 0x08) return { value: bytes[offset] === 1, next: offset + 1 };
  if (type === 0x09) return { value: readInt64(bytes, offset), next: offset + 8 };
  if (type === 0x10) return { value: readInt32(bytes, offset), next: offset + 4 };
  if (type === 0x11) return { value: readInt64(bytes, offset + 4), next: offset + 8 };
  if (type === 0x12) return { value: readInt64(bytes, offset), next: offset + 8 };
  if (type === 0x13) return { value: null, next: offset + 16 };
  throw new Error('unsupported BSON type 0x' + type.toString(16));
}

function decodeDocument(bytes, start) {
  const length = readInt32(bytes, start);
  const end = start + length;
  const doc = {};
  let offset = start + 4;
  while (offset < end - 1) {
    const type = bytes[offset];
    offset++;
    let nameEnd = offset;
    while (bytes[nameEnd] !== 0) nameEnd++;
    const name = utf8Decode(bytes.slice(offset, nameEnd));
    const field = decodeBsonValue(bytes, nameEnd + 1, type);
    doc[name] = field.value;
    offset = field.next;
  }
  return { doc: doc, next: end };
}

function buildOpMsg(requestId, document) {
  // flagBits (0) followed by one kind-0 section holding the command document.
  const body = [0, 0, 0, 0, 0].concat(document);
  return int32le(body.length + 16)
    .concat(int32le(requestId))
    .concat(int32le(0))
    .concat(int32le(OP_MSG))
    .concat(body);
}

function readOpMsg(reader) {
  const header = reader.readExact(16);
  if (!header) throw new Error('connection closed while reading a MongoDB message header');
  const total = readInt32(header, 0);
  const opcode = readInt32(header, 12);
  if (opcode !== OP_MSG) throw new Error('unexpected MongoDB opcode ' + opcode);
  if (total < 16 || total > MAX_MESSAGE_BYTES) throw new Error('implausible MongoDB message length ' + total);

  const body = reader.readExact(total - 16);
  if (!body) throw new Error('truncated MongoDB message');

  let offset = 4; // flagBits
  while (offset < body.length) {
    const kind = body[offset];
    offset++;
    if (kind === 0) return decodeDocument(body, offset).doc;
    if (kind === 1) {
      offset += readInt32(body, offset);
      continue;
    }
    throw new Error('unsupported OP_MSG section kind ' + kind);
  }
  throw new Error('OP_MSG reply carried no body section');
}

function commandOk(doc) {
  const ok = doc.ok;
  return ok === 1 || ok === true || ok === 1.0;
}

function describeError(doc) {
  const message = doc.errmsg || doc.error || 'command failed';
  return doc.code ? message + ' (code ' + doc.code + ')' : message;
}

function runCommand(conn, reader, requestId, elements) {
  conn.write(b64Encode(buildOpMsg(requestId, bsonDocument(elements))));
  const doc = readOpMsg(reader);
  if (!commandOk(doc)) throw new Error('MongoDB error: ' + describeError(doc));
  return doc;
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
  let u = hmacBytes(password, salt.concat([0, 0, 0, 1]));
  const out = u.slice();
  for (let i = 1; i < iterations; i++) {
    u = hmacBytes(password, u);
    for (let j = 0; j < out.length; j++) out[j] ^= u[j];
  }
  return out;
}

function escapeSaslName(name) {
  // RFC 5802 escapes "=" and "," inside the SASL username.
  return String(name).replace(/=/g, '=3D').replace(/,/g, '=2C');
}

function payloadOf(doc) {
  const payload = doc.payload;
  if (!payload || !payload.bytes) throw new Error('MongoDB SASL reply carried no payload');
  return utf8Decode(payload.bytes);
}

function authenticate(conn, reader, config, requestId) {
  const user = String(config.username);
  const password = config.password ? String(config.password) : '';
  const authSource = config.authSource ? String(config.authSource) : 'admin';

  const nonce = makeNonce();
  const clientFirstBare = 'n=' + escapeSaslName(user) + ',r=' + nonce;
  const clientFirst = 'n,,' + clientFirstBare;

  const start = runCommand(conn, reader, requestId, [
    bsonInt32('saslStart', 1),
    bsonString('mechanism', 'SCRAM-SHA-256'),
    bsonBinary('payload', 0, utf8Encode(clientFirst)),
    bsonString('$db', authSource),
  ]);

  const serverFirst = payloadOf(start);
  const fields = parseScram(serverFirst);
  if (!fields.r || fields.r.indexOf(nonce) !== 0) throw new Error('SCRAM server nonce mismatch');
  if (!fields.s || !fields.i) throw new Error('SCRAM server-first message is incomplete');

  const iterations = parseInt(fields.i, 10);
  if (!(iterations > 0) || iterations > MAX_SCRAM_ITERATIONS) {
    throw new Error('unsupported SCRAM iteration count ' + fields.i);
  }

  const saltedPassword = pbkdf2Sha256(utf8Encode(password), b64Decode(fields.s), iterations);
  const clientKey = hmacBytes(saltedPassword, utf8Encode('Client Key'));
  const storedKey = sha256Bytes(byteString(clientKey));
  const withoutProof = 'c=biws,r=' + fields.r;
  const authMessage = clientFirstBare + ',' + serverFirst + ',' + withoutProof;
  const clientSignature = hmacBytes(storedKey, utf8Encode(authMessage));
  const serverKey = hmacBytes(saltedPassword, utf8Encode('Server Key'));
  const serverSignature = hmacBytes(serverKey, utf8Encode(authMessage));

  const conversationId = start.conversationId;
  if (conversationId === undefined || conversationId === null) throw new Error('MongoDB did not return a conversationId');

  const clientFinal = withoutProof + ',p=' + b64Encode(xorBytes(clientKey, clientSignature));
  let reply = runCommand(conn, reader, requestId + 1, [
    bsonInt32('saslContinue', 1),
    bsonInt32('conversationId', conversationId),
    bsonBinary('payload', 0, utf8Encode(clientFinal)),
    bsonString('$db', authSource),
  ]);

  for (let round = 0; round < 4 && reply.done !== true; round++) {
    reply = runCommand(conn, reader, requestId + 2 + round, [
      bsonInt32('saslContinue', 1),
      bsonInt32('conversationId', conversationId),
      bsonBinary('payload', 0, utf8Encode(clientFinal)),
      bsonString('$db', authSource),
    ]);
  }

  const finalFields = parseScram(payloadOf(reply));
  if (!finalFields.v || hexEncode(b64Decode(finalFields.v)) !== hexEncode(serverSignature)) {
    throw new Error('SCRAM server signature mismatch');
  }
}

function check(ctx) {
  const started = host.util.now();
  const config = (ctx && ctx.config) || {};
  const target = parseTarget(ctx.target, DEFAULT_PORT);
  const timeoutMs = Math.min(ctx.timeoutMs || 10000, 30000);
  const database = config.database ? String(config.database) : 'admin';

  if (config.username && !config.password) throw new Error('check-mongodb: password is required when a username is set');

  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs, tls: !!config.tls });
  try {
    const reader = createReader(conn);
    const hello = runCommand(conn, reader, 1, [bsonInt32('hello', 1), bsonString('$db', 'admin')]);

    if (config.username) authenticate(conn, reader, config, 10);

    runCommand(conn, reader, 20, [bsonInt32('ping', 1), bsonString('$db', database)]);

    const version = hello.maxWireVersion !== undefined ? ' (maxWireVersion ' + hello.maxWireVersion + ')' : '';
    return {
      ok: true,
      latencyMs: host.util.now() - started,
      message: 'hello + ping ok on ' + database + version + (config.username ? ', authenticated as ' + config.username : ''),
    };
  } finally {
    conn.close();
  }
}

module.exports = { check: check };
