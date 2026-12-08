// Shared runtime for Bangzi check plugins.
//
// This file is never loaded on its own: the host reads exactly one self-contained
// script per plugin, so scripts/build.js bundles it into each package's index.js
// with `bun build --format=cjs --target=browser`. The source is therefore written
// as CommonJS (see the `export =` at the bottom) and is synchronous — the host
// sandbox has no promises, no require and no entropy of its own, and the bundler
// does not downlevel async functions.
//
// Everything that speaks to the host goes through the injected `host` global. It
// is a free variable on purpose: the bundle is evaluated as
// `new Function('module', 'exports', 'host', source)`, so the wrapper module
// bun generates for this file still closes over it.

// Protocols move bytes, and the sandbox hands out no typed array to hold them: a
// packet is an array of 0..255 integers everywhere in here, and the base64 a
// connection actually carries only appears at its edge.
type Bytes = number[];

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
function byteString(bytes: Bytes): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function utf8Encode(text: string): Bytes {
  const out: Bytes = [];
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

function utf8Decode(bytes: Bytes): string {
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

function hexEncode(bytes: Bytes): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_ALPHABET.charAt(bytes[i] >> 4) + HEX_ALPHABET.charAt(bytes[i] & 15);
  return out;
}

function hexDecode(hex: string): Bytes {
  const out: Bytes = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.substr(i, 2), 16));
  return out;
}

// The host renders base64 as a byte string, protocol code works on byte arrays.
function base64Encode(bytes: Bytes): string {
  return host.crypto.base64encode(byteString(bytes));
}

function base64Decode(text: string): Bytes {
  const bytes = host.crypto.base64decode(String(text));
  const out: Bytes = [];
  for (let i = 0; i < bytes.length; i++) out.push(bytes.charCodeAt(i));
  return out;
}

function xorBytes(a: Bytes, b: Bytes): Bytes {
  const out: Bytes = [];
  for (let i = 0; i < a.length; i++) out.push(a[i] ^ (i < b.length ? b[i] : 0));
  return out;
}

// xorBytes reads past the end of the mask as zero, which is what a fixed-length
// comparison wants. An authentication plugin that hides a password under a
// shorter nonce has to replay the nonce instead, so the two stay separate.
function xorCyclic(bytes: Bytes, key: Bytes): Bytes {
  if (!key || !key.length) throw new Error('xorCyclic: key must not be empty');
  const out: Bytes = [];
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i] ^ key[i % key.length]);
  return out;
}

// ---------------------------------------------------------------------------
// Digest adapters
// ---------------------------------------------------------------------------

// The hash functions take a byte string, the HMAC keys are byte arrays.

function hmacBytes(key: Bytes, message: Bytes): Bytes {
  return hexDecode(host.crypto.hmacSha256(byteString(key), byteString(message), 'hex'));
}

function sha256Bytes(value: string): Bytes {
  return hexDecode(host.crypto.sha256(value, 'hex'));
}

function sha1Bytes(value: string): Bytes {
  return hexDecode(host.crypto.sha1(value, 'hex'));
}

function md5Hex(value: string): string {
  return host.crypto.md5(value, 'hex');
}

// RSA-OAEP under a key the peer handed out mid-conversation, returning the
// ciphertext bytes. The hash names the caller's protocol rather than defaulting
// to the strongest option, because a server that checks SHA-1 cannot be upgraded
// from here — it would only produce bytes it refuses.
function rsaEncrypt(publicKeyPem: string, bytes: Bytes, hashName: 'sha1' | 'sha256'): Bytes {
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
function requireHostApi(available: unknown, capability: string, advice: string): void {
  if (available) return;
  throw new Error('this bangzi does not provide ' + capability + ' — ' + advice);
}

// Upgrade an already-open connection, which is how a protocol that negotiates
// encryption in band gets it. `field` names the configuration option that asked
// for the upgrade, so the message can point at the one thing to turn off.
function startTls(conn: HostNetConnection, options: HostNetStartTlsOptions, field: string): HostNetTLSInfo {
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
// Transport
// ---------------------------------------------------------------------------

// A host call that cannot complete throws a goja GoError: its `message` is Go's own
// text and its value stringifies with the worker's frames after it, which is a stack
// from the host's source sitting in an operator's incident. Keep the first line of the
// message, without the `host: ` tag, and without the URL Go quotes inside it — a
// webhook channel keeps its credential there.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  let message = String(failure.message || cause).split('\n')[0];
  if (message.slice(0, 6) === 'host: ') message = message.slice(6);
  const quoted = message.indexOf('": ');
  if (quoted !== -1) return message.slice(quoted + 3);
  // A one-word tag is the operation, which the sentence around it already names; a
  // phrase (`options must be an object: …`) is the message itself, so it stays put.
  const tag = /^[a-z]+: (.+)$/.exec(message);
  return tag ? tag[1] : message;
}

// `what` says which operation was attempted on a handle that no longer carries the
// address, so a failure names the socket it happened on.
function hostCall<T>(what: string, run: () => T): T {
  try {
    return run();
  } catch (cause) {
    throw new Error(what + ': ' + hostErrorReason(cause));
  }
}

// The dial every check plugin makes. `host: connect <address>: ...` already names the
// address, so the reason is the whole sentence; the calls on the handle it returns do
// not, so the handle is wrapped and adds it. `startTls` is copied only when the host
// has it, so a caller's `requireHostApi` probe still sees the gap on an older bangzi.
function connect(options: HostNetConnectOptions): HostNetConnection {
  const label = options.host + ':' + options.port;
  let conn: HostNetConnection;
  try {
    conn = host.net.connect(options);
  } catch (cause) {
    throw new Error(hostErrorReason(cause));
  }
  const guarded: Partial<HostNetConnection> = {
    read: function (n: number) {
      return hostCall('read from ' + label, function () { return conn.read(n); });
    },
    write: function (bytes: string) {
      return hostCall('write to ' + label, function () { return conn.write(bytes); });
    },
    close: function () {
      hostCall('close of ' + label, function () { conn.close(); });
    },
  };
  if (typeof conn.startTls === 'function') {
    guarded.startTls = function (options?: HostNetStartTlsOptions) {
      return hostCall('TLS upgrade on ' + label, function () { return conn.startTls(options || {}); });
    };
  }
  return guarded as HostNetConnection;
}

// ---------------------------------------------------------------------------
// Integers
// ---------------------------------------------------------------------------

// Endianness is part of the name everywhere: PostgreSQL and MySQL's text result
// rows are big-endian while their packet headers are little-endian, and MongoDB
// is little-endian throughout. A bare readInt32 invites the wrong copy.

function readInt32BE(bytes: Bytes, offset: number): number {
  return (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
}

function readUint32BE(bytes: Bytes, offset: number): number {
  return readInt32BE(bytes, offset) >>> 0;
}

function readInt32LE(bytes: Bytes, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24);
}

function readUint32LE(bytes: Bytes, offset: number): number {
  return readInt32LE(bytes, offset) >>> 0;
}

function readInt64LE(bytes: Bytes, offset: number): number {
  return readInt32LE(bytes, offset + 4) * 4294967296 + readUint32LE(bytes, offset);
}

function readDoubleLE(bytes: Bytes, offset: number): number {
  const low = readUint32LE(bytes, offset);
  const high = readUint32LE(bytes, offset + 4);
  const sign = high & 0x80000000 ? -1 : 1;
  const exponent = (high >>> 20) & 0x7ff;
  const mantissa = (high & 0xfffff) * 4294967296 + low;
  if (exponent === 0) return sign * mantissa * Math.pow(2, -1074);
  if (exponent === 0x7ff) return mantissa ? NaN : sign * Infinity;
  return sign * (mantissa + 4503599627370496) * Math.pow(2, exponent - 1075);
}

function pushUint32BE(out: Bytes, value: number): void {
  out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function pushUint32LE(out: Bytes, value: number): void {
  out.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function int32LE(value: number): Bytes {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function pushCString(out: Bytes, text: string): void {
  const bytes = utf8Encode(text);
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
  out.push(0);
}

// A configuration field the console renders as a one-line input cannot carry the
// line breaks a PEM needs, and pasting into one drops them silently, so an
// escaped newline is taken as the spelling of one.
function normalizePem(text: string): string {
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
interface Cursor {
  remaining(): number;
  atEnd(): boolean;
  skip(count: number): void;
  byte(): number;
  uint16LE(): number;
  uint16BE(): number;
  uint32LE(): number;
  int32BE(): number;
  bytes(count: number): Bytes;
  text(count: number): string;
  /** A NUL terminated string, which is how every protocol here carries a name. */
  cstr(): string;
}

function createCursor(bytes: Bytes): Cursor {
  let offset = 0;

  function take(count: number): Bytes {
    const out = bytes.slice(offset, offset + count);
    offset += count;
    return out;
  }

  return {
    remaining: function () { return bytes.length - offset; },
    atEnd: function () { return offset >= bytes.length; },
    skip: function (count: number) { offset += count; },
    byte: function () { return bytes[offset++]; },
    uint16LE: function () { const v = bytes[offset] | (bytes[offset + 1] << 8); offset += 2; return v; },
    uint16BE: function () { const v = (bytes[offset] << 8) | bytes[offset + 1]; offset += 2; return v; },
    uint32LE: function () { const v = readUint32LE(bytes, offset); offset += 4; return v; },
    int32BE: function () { const v = readInt32BE(bytes, offset); offset += 4; return v; },
    bytes: take,
    text: function (count: number) { return utf8Decode(take(count)); },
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
function trimTrailingNul(bytes: Bytes): Bytes {
  const out = bytes.slice();
  while (out.length > 0 && out[out.length - 1] === 0) out.pop();
  return out;
}

// ---------------------------------------------------------------------------
// Buffered connection reader
// ---------------------------------------------------------------------------

// host.net.connect hands back base64 chunks of an arbitrary length, and every
// protocol here needs "give me exactly n bytes" plus a scan for a delimiter.
interface PacketReader {
  /** The next `n` bytes, or null once the peer has closed. */
  readExact(n: number): Bytes | null;
}

function createReader(conn: HostNetConnection, opts?: { maxBufferBytes?: number }): PacketReader {
  const cap = (opts && opts.maxBufferBytes) || MAX_MESSAGE_BYTES;
  let buffer: Bytes = [];
  let offset = 0;
  let eof = false;

  function fill(n: number): boolean {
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
    readExact: function (n: number) {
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
function parseTarget(target: string, defaultPort: number): { host: string; port: number } {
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
function clampTimeoutMs(ctx: { timeoutMs?: number } | null | undefined): number {
  return Math.min((ctx && ctx.timeoutMs) || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
}

// ---------------------------------------------------------------------------
// SCRAM-SHA-256
// ---------------------------------------------------------------------------
//
// The math is shared, the envelope is not: PostgreSQL carries these strings in
// plain 'p' messages, MongoDB wraps them in BSON OP_MSG commands.

function parseScram(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = text.split(',');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0) out[parts[i].slice(0, eq)] = parts[i].slice(eq + 1);
  }
  return out;
}

// PBKDF2 with a single 32-byte block: U1 = HMAC(pw, salt || INT32BE(1)).
function pbkdf2Sha256(password: Bytes, salt: Bytes, iterations: number): Bytes {
  let u = hmacBytes(password, salt.concat([0, 0, 0, 1]));
  const out = u.slice();
  for (let i = 1; i < iterations; i++) {
    u = hmacBytes(password, u);
    for (let j = 0; j < out.length; j++) out[j] ^= u[j];
  }
  return out;
}

// RFC 5802 escapes "=" and "," inside the SASL username.
function escapeSaslName(name: string): string {
  return String(name).replace(/=/g, '=3D').replace(/,/g, '=2C');
}

// 18 bytes render as 24 unpadded base64 characters, and the base64 alphabet is
// legal in a nonce — only comma and colon are not. The sandbox has no entropy of
// its own, so this has to come from the host.
function scramNonce(): string {
  return host.crypto.randomBytes(18);
}

// The client's two nonces plus the signature it expects back, carried across the
// three messages of a SCRAM exchange.
interface ScramState {
  clientNonce: string;
  clientFirstBare: string;
  serverSignature?: Bytes | null;
}

// state is { clientNonce, clientFirstBare }. Returns the client-final message
// without proof, the raw proof bytes and the signature the server must echo.
function scramFinal(state: ScramState, serverFirst: string, password: string): {
  withoutProof: string;
  clientProof: Bytes;
  serverSignature: Bytes;
} {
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

// What a check plugin hands back from its protocol decode, and the three
// assertion fields every check's configSchema carries.
interface QueryResult {
  columns: string[];
  rows: Bytes[] | unknown[][];
}

interface AssertionConfig {
  expectColumn?: string | number;
  expectOperator?: string;
  expectValue?: string | number | null;
}

function compare(actual: unknown, operator: string, expected: string): boolean {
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
function evaluateAssertion(config: AssertionConfig, result: QueryResult): { ok: boolean; detail: string } {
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

// The public surface a check plugin sees through `require(...)`.
const runtime = {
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
  connect: connect,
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

// `export =` is how TypeScript spells the CommonJS assignment this file needs:
// both the bundler and the test's transpile step lower it to
// `module.exports = runtime`. A bare `module.exports = {}` statement would leave
// the file looking like a script to a type reader, so a plugin's `require()` of it
// resolved to nothing, and an ESM `export` would resolve to a namespace that a
// CommonJS entry cannot require at all — the bundler quietly turns that
// `require()` into `{}`.
export = runtime;
