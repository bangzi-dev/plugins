// Shared runtime for Bangzi check plugins.
//
// This file is never loaded on its own: the host reads exactly one self-contained
// script per plugin, so scripts/build.js bundles it into each package's index.js
// with `bun build --format=cjs --target=browser`. The source here is therefore
// CommonJS and synchronous — the host sandbox has no promises, no require and no
// entropy of its own, and the bundler does not downlevel async functions.
//
// Everything that speaks to the host goes through the injected `host` global. It
// is a free variable on purpose: the bundle is evaluated as
// `new Function('module', 'exports', 'host', source)`, so the wrapper module
// bun generates for this file still closes over it.

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

// A health check never legitimately reads megabytes from a peer. The cap turns a
// hostile or confused server into an error instead of an out-of-memory kill, and
// the reader enforces it for every protocol.
const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_ROWS_LIMIT = 1000;
// SCRAM servers may advertise any iteration count; past this the loop would be a
// denial-of-service vector against the monitoring process itself.
const MAX_SCRAM_ITERATIONS = 100000;
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TIMEOUT_MS = 30000;

const HEX_ALPHABET = '0123456789abcdef';

// ---------------------------------------------------------------------------
// Byte strings
// ---------------------------------------------------------------------------

// host.crypto takes one UTF-16 code unit per byte and refuses anything above 255,
// so binary data has to be flattened before it is hashed or written.
function byteString(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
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

function hexEncode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_ALPHABET.charAt(bytes[i] >> 4) + HEX_ALPHABET.charAt(bytes[i] & 15);
  return out;
}

function hexDecode(hex) {
  const out = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.substr(i, 2), 16));
  return out;
}

// The host renders base64 as a byte string, protocol code works on byte arrays.
function base64Encode(bytes) {
  return host.crypto.base64encode(byteString(bytes));
}

function base64Decode(text) {
  const bytes = host.crypto.base64decode(String(text));
  const out = [];
  for (let i = 0; i < bytes.length; i++) out.push(bytes.charCodeAt(i));
  return out;
}

function xorBytes(a, b) {
  const out = [];
  for (let i = 0; i < a.length; i++) out.push(a[i] ^ (i < b.length ? b[i] : 0));
  return out;
}

// xorBytes reads past the end of the mask as zero, which is what a fixed-length
// comparison wants. An authentication plugin that hides a password under a
// shorter nonce has to replay the nonce instead, so the two stay separate.
function xorCyclic(bytes, key) {
  if (!key || !key.length) throw new Error('xorCyclic: key must not be empty');
  const out = [];
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i] ^ key[i % key.length]);
  return out;
}

// ---------------------------------------------------------------------------
// Digest adapters
// ---------------------------------------------------------------------------

// The hash functions take a byte string, the HMAC keys are byte arrays.

function hmacBytes(key, message) {
  return hexDecode(host.crypto.hmacSha256(byteString(key), byteString(message), 'hex'));
}

function sha256Bytes(value) {
  return hexDecode(host.crypto.sha256(value, 'hex'));
}

function sha1Bytes(value) {
  return hexDecode(host.crypto.sha1(value, 'hex'));
}

function md5Hex(value) {
  return host.crypto.md5(value, 'hex');
}

// RSA-OAEP under a key the peer handed out mid-conversation, returning the
// ciphertext bytes. The hash names the caller's protocol rather than defaulting
// to the strongest option, because a server that checks SHA-1 cannot be upgraded
// from here — it would only produce bytes it refuses.
function rsaEncrypt(publicKeyPem, bytes, hashName) {
  const cipher = host.crypto.rsaEncrypt(String(publicKeyPem), byteString(bytes), hashName, 'base64');
  return base64Decode(cipher);
}

// ---------------------------------------------------------------------------
// Host capability guards
// ---------------------------------------------------------------------------

// A plugin that needs a primitive an older bangzi does not have must say what is
// missing and what to do about it, because the operator sees one line of failure
// text and nothing else. The check belongs here so the wording stays the same
// across packages; the advice belongs to the caller, which knows which account
// type or configuration field is in reach.
function requireHostApi(available, capability, advice) {
  if (available) return;
  throw new Error('this bangzi does not provide ' + capability + ' — ' + advice);
}

// Upgrade an already-open connection, which is how a protocol that negotiates
// encryption in band gets it. `field` names the configuration option that asked
// for the upgrade, so the message can point at the one thing to turn off.
function startTls(conn, options, field) {
  requireHostApi(
    typeof conn.startTls === 'function',
    'a TLS upgrade on an open connection',
    'upgrade to bangzi 1.2 or later, or set ' + field + ' to "off"'
  );
  const info = conn.startTls(options || {});
  if (!info || !info.version) throw new Error('TLS upgrade reported no negotiated version');
  return info;
}

// ---------------------------------------------------------------------------
// Integers
// ---------------------------------------------------------------------------

// Endianness is part of the name everywhere: PostgreSQL and MySQL's text result
// rows are big-endian while their packet headers are little-endian, and MongoDB
// is little-endian throughout. A bare readInt32 invites the wrong copy.

function readInt32BE(bytes, offset) {
  return (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
}

function readUint32BE(bytes, offset) {
  return readInt32BE(bytes, offset) >>> 0;
}

function readInt32LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24);
}

function readUint32LE(bytes, offset) {
  return readInt32LE(bytes, offset) >>> 0;
}

function readInt64LE(bytes, offset) {
  return readInt32LE(bytes, offset + 4) * 4294967296 + readUint32LE(bytes, offset);
}

function readDoubleLE(bytes, offset) {
  const low = readUint32LE(bytes, offset);
  const high = readUint32LE(bytes, offset + 4);
  const sign = high & 0x80000000 ? -1 : 1;
  const exponent = (high >>> 20) & 0x7ff;
  const mantissa = (high & 0xfffff) * 4294967296 + low;
  if (exponent === 0) return sign * mantissa * Math.pow(2, -1074);
  if (exponent === 0x7ff) return mantissa ? NaN : sign * Infinity;
  return sign * (mantissa + 4503599627370496) * Math.pow(2, exponent - 1075);
}

function pushUint32BE(out, value) {
  out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function pushUint32LE(out, value) {
  out.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function int32LE(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function pushCString(out, text) {
  const bytes = utf8Encode(text);
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
  out.push(0);
}

// A configuration field the console renders as a one-line input cannot carry the
// line breaks a PEM needs, and pasting into one drops them silently, so an
// escaped newline is taken as the spelling of one.
function normalizePem(text) {
  return String(text).replace(/\\n/g, '\n');
}

// ---------------------------------------------------------------------------
// Packet cursor
// ---------------------------------------------------------------------------

// Every one of these protocols is "read a byte, skip a filler, take n more", and
// written out by hand that arithmetic becomes most of the file — and the place a
// filler byte gets counted twice or skipped. One forward-only walk keeps a decode
// readable as a description of the packet.
//
// Endianness stays in the method name for the reason the read helpers carry it:
// these protocols are mixed, MySQL's packet header is little-endian while
// PostgreSQL's row data is big-endian.
function createCursor(bytes) {
  let offset = 0;

  function take(count) {
    const out = bytes.slice(offset, offset + count);
    offset += count;
    return out;
  }

  // Endianness stays in the method name for the reason the read helpers carry
  // it: these protocols are mixed, and a bare int32() is how a big-endian row
  // length ends up read little-endian.
  return {
    remaining: function () { return bytes.length - offset; },
    atEnd: function () { return offset >= bytes.length; },
    skip: function (count) { offset += count; },
    byte: function () { return bytes[offset++]; },
    uint16LE: function () { const v = bytes[offset] | (bytes[offset + 1] << 8); offset += 2; return v; },
    uint16BE: function () { const v = (bytes[offset] << 8) | bytes[offset + 1]; offset += 2; return v; },
    uint32LE: function () { const v = readUint32LE(bytes, offset); offset += 4; return v; },
    int32BE: function () { const v = readInt32BE(bytes, offset); offset += 4; return v; },
    bytes: take,
    text: function (count) { return utf8Decode(take(count)); },
    // A NUL terminated string, which is how every protocol here carries a name.
    cstr: function () {
      let end = offset;
      while (end < bytes.length && bytes[end] !== 0) end++;
      const value = utf8Decode(bytes.slice(offset, end));
      offset = end + 1;
      return value;
    },
  };
}

// Trailing NUL padding shows up on auth data and on the terminator of a string
// list, where the count that follows it is the length without the padding.
function trimTrailingNul(bytes) {
  const out = bytes.slice();
  while (out.length > 0 && out[out.length - 1] === 0) out.pop();
  return out;
}

// ---------------------------------------------------------------------------
// Buffered connection reader
// ---------------------------------------------------------------------------

// host.net.connect hands back base64 chunks of an arbitrary length, and every
// protocol here needs "give me exactly n bytes" plus a scan for a delimiter.
// `conn` is the host connection; opts.maxBufferBytes bounds what is retained.
function createReader(conn, opts) {
  const cap = (opts && opts.maxBufferBytes) || MAX_MESSAGE_BYTES;
  let buffer = [];
  let offset = 0;
  let eof = false;

  function fill(n) {
    if (n > cap) {
      throw new Error('read window of ' + n + ' bytes exceeds the ' + cap + ' byte plugin limit');
    }
    while (buffer.length - offset < n && !eof) {
      const chunk = conn.read(n - (buffer.length - offset));
      if (chunk === null || chunk === undefined) {
        eof = true;
        break;
      }
      const bytes = base64Decode(chunk);
      if (bytes.length === 0) {
        eof = true;
        break;
      }
      buffer = buffer.slice(offset).concat(bytes);
      offset = 0;
      if (buffer.length > cap) {
        throw new Error('peer delivered ' + buffer.length + ' bytes for a ' + n + ' byte read');
      }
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

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

// A target arrives as "host", "host:port" or a URL-ish string with credentials
// and a path that the check does not use. IPv6 has to stay bracket-aware.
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

// The scheduler gives a plugin its deadline; a check that outlives it is killed
// anyway, so clamping keeps the timeout honest instead of optimistic.
function clampTimeoutMs(ctx) {
  return Math.min((ctx && ctx.timeoutMs) || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
}

// ---------------------------------------------------------------------------
// SCRAM-SHA-256
// ---------------------------------------------------------------------------
//
// The math is shared, the envelope is not: PostgreSQL carries these strings in
// plain 'p' messages, MongoDB wraps them in BSON OP_MSG commands.

function parseScram(text) {
  const out = {};
  const parts = text.split(',');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0) out[parts[i].slice(0, eq)] = parts[i].slice(eq + 1);
  }
  return out;
}

// PBKDF2 with a single 32-byte block: U1 = HMAC(pw, salt || INT32BE(1)).
function pbkdf2Sha256(password, salt, iterations) {
  let u = hmacBytes(password, salt.concat([0, 0, 0, 1]));
  const out = u.slice();
  for (let i = 1; i < iterations; i++) {
    u = hmacBytes(password, u);
    for (let j = 0; j < out.length; j++) out[j] ^= u[j];
  }
  return out;
}

// RFC 5802 escapes "=" and "," inside the SASL username.
function escapeSaslName(name) {
  return String(name).replace(/=/g, '=3D').replace(/,/g, '=2C');
}

// 18 bytes render as 24 unpadded base64 characters, and the base64 alphabet is
// legal in a nonce — only comma and colon are not. The sandbox has no entropy of
// its own, so this has to come from the host.
function scramNonce() {
  return host.crypto.randomBytes(18);
}

// state is { clientNonce, clientFirstBare }. Returns the client-final message
// without proof, the raw proof bytes and the signature the server must echo.
function scramFinal(state, serverFirst, password) {
  const fields = parseScram(serverFirst);
  if (!fields.r || fields.r.indexOf(state.clientNonce) !== 0) throw new Error('SCRAM server nonce mismatch');
  if (!fields.s || !fields.i) throw new Error('SCRAM server-first message is incomplete');

  const iterations = parseInt(fields.i, 10);
  if (!(iterations > 0) || iterations > MAX_SCRAM_ITERATIONS) {
    throw new Error('unsupported SCRAM iteration count ' + fields.i);
  }

  const saltedPassword = pbkdf2Sha256(utf8Encode(password), base64Decode(fields.s), iterations);
  const clientKey = hmacBytes(saltedPassword, utf8Encode('Client Key'));
  const storedKey = sha256Bytes(byteString(clientKey));
  const withoutProof = 'c=biws,r=' + fields.r;
  const authMessage = state.clientFirstBare + ',' + serverFirst + ',' + withoutProof;
  const clientSignature = hmacBytes(storedKey, utf8Encode(authMessage));

  const serverKey = hmacBytes(saltedPassword, utf8Encode('Server Key'));
  return {
    withoutProof: withoutProof,
    clientProof: xorBytes(clientKey, clientSignature),
    serverSignature: hmacBytes(serverKey, utf8Encode(authMessage)),
  };
}

// ---------------------------------------------------------------------------
// Result assertions
// ---------------------------------------------------------------------------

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

// Asserts on the first row only: a bounded query has one interesting row, and
// silently checking row 0 of many would make a passing check meaningless.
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

module.exports = {
  MAX_MESSAGE_BYTES: MAX_MESSAGE_BYTES,
  MAX_ROWS_LIMIT: MAX_ROWS_LIMIT,
  MAX_SCRAM_ITERATIONS: MAX_SCRAM_ITERATIONS,
  HEX_ALPHABET: HEX_ALPHABET,

  byteString: byteString,
  utf8Encode: utf8Encode,
  utf8Decode: utf8Decode,
  hexEncode: hexEncode,
  hexDecode: hexDecode,
  base64Encode: base64Encode,
  base64Decode: base64Decode,
  xorBytes: xorBytes,
  xorCyclic: xorCyclic,

  hmacBytes: hmacBytes,
  sha256Bytes: sha256Bytes,
  sha1Bytes: sha1Bytes,
  md5Hex: md5Hex,
  rsaEncrypt: rsaEncrypt,

  readInt32BE: readInt32BE,
  readUint32BE: readUint32BE,
  readInt32LE: readInt32LE,
  readUint32LE: readUint32LE,
  readInt64LE: readInt64LE,
  readDoubleLE: readDoubleLE,
  pushUint32BE: pushUint32BE,
  pushUint32LE: pushUint32LE,
  int32LE: int32LE,
  pushCString: pushCString,
  normalizePem: normalizePem,

  createReader: createReader,
  createCursor: createCursor,
  trimTrailingNul: trimTrailingNul,
  requireHostApi: requireHostApi,
  startTls: startTls,
  parseTarget: parseTarget,
  clampTimeoutMs: clampTimeoutMs,

  parseScram: parseScram,
  pbkdf2Sha256: pbkdf2Sha256,
  escapeSaslName: escapeSaslName,
  scramNonce: scramNonce,
  scramFinal: scramFinal,

  compare: compare,
  evaluateAssertion: evaluateAssertion,
};
