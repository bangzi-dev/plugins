// MySQL / MariaDB check plugin.
//
// Implements the parts of the client/server protocol a monitor needs, on top of
// the handle returned by host.net.connect: handshake parsing, TLS negotiation,
// authentication (mysql_native_password, the caching_sha2_password fast path and
// its full authentication), COM_QUERY and text result sets. Byte, cursor, reader
// and assertion helpers come from @bangzi-dev/plugin-runtime, which
// scripts/build.js inlines into index.js.

import rt = require('@bangzi-dev/plugin-runtime');

type Bytes = number[];
type PacketReader = ReturnType<typeof rt.createReader>;
type Cursor = ReturnType<typeof rt.createCursor>;
type Target = ReturnType<typeof rt.parseTarget>;

const DEFAULT_PORT = 3306;

// Only the capabilities this plugin actually implements are advertised. The
// length-encoded client-data flag is deliberately absent: the auth response is
// at most 32 bytes, so the single length byte below is all it ever needs.
const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_SSL = 0x00000800;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;

const MAX_PACKET_SIZE = 0x01000000;
const UTF8MB4_GENERAL_CI = 45;

// Mirrors manifest.configSchema: the host validates the shape before a check runs,
// so naming it here is a narrowing rather than a promise, and it is what turns a
// read of a field the schema does not have into a build error.
interface MysqlConfig {
  username?: string;
  password?: string;
  database?: string;
  tlsMode?: 'off' | 'required' | 'verify-ca' | 'verify-full';
  tlsRootCert?: string;
  tlsServerName?: string;
  mode?: 'liveness' | 'assert';
  query?: string;
  expectColumn?: string;
  expectOperator?: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'notEmpty' | 'empty';
  expectValue?: string;
  maxRows?: number;
}

interface Packet {
  seq: number;
  payload: Bytes;
}

interface Greeting {
  serverVersion: string;
  connectionId: number;
  capabilities: number;
  salt: Bytes;
  authPlugin: string;
}

// A text result set: every column arrives as a length-encoded string, or as NULL.
interface QueryResult {
  columns: string[];
  rows: (string | null)[][];
}

// Packet framing is little-endian, and the length header is only 24 bits wide.
function readPacket(reader: PacketReader): Packet | null {
  const header = reader.readExact(4);
  if (!header) return null;
  const length = header[0] | (header[1] << 8) | (header[2] << 16);
  const payload = reader.readExact(length);
  if (!payload) throw new Error('truncated MySQL packet body');
  return { seq: header[3], payload: payload };
}

function writePacket(conn: HostNetConnection, seq: number, payload: Bytes): void {
  const frame = [payload.length & 0xff, (payload.length >> 8) & 0xff, (payload.length >> 16) & 0xff, seq & 0xff];
  for (let i = 0; i < payload.length; i++) frame.push(payload[i]);
  conn.write(rt.base64Encode(frame));
}

// Length-encoded integer: the first byte is either the value or a marker for how
// many bytes follow it, with 0xfb standing for NULL. The cursor consumes the
// marker, so a decode reads as a description of the packet.
function lenenc(cur: Cursor): number | null {
  const first = cur.byte();
  if (first < 0xfb) return first;
  if (first === 0xfb) return null;
  if (first === 0xfc) return cur.uint16LE();
  if (first === 0xfd) {
    const three = cur.bytes(3);
    return three[0] | (three[1] << 8) | (three[2] << 16);
  }
  // 0xfe carries 8 bytes; the low 32 bits are enough for anything we read.
  const low = cur.uint32LE();
  cur.skip(4);
  return low;
}

function lenstr(cur: Cursor): string | null {
  const length = lenenc(cur);
  return length === null ? null : cur.text(length);
}

function parseErrorPacket(payload: Bytes): string {
  const cur = rt.createCursor(payload);
  cur.skip(1); // the 0xff marker
  const code = cur.uint16LE();
  // The SQL state arrives only under CLIENT_PROTOCOL_41, prefixed by '#'.
  const state = payload[3] === 0x23 ? cur.text(6).slice(1) : '';
  return code + (state ? ' (' + state + ')' : '') + ' ' + cur.text(cur.remaining());
}

function parseGreeting(payload: Bytes): Greeting {
  const cur = rt.createCursor(payload);
  const protocol = cur.byte();
  if (protocol !== 10) throw new Error('unsupported MySQL protocol version ' + protocol);

  const serverVersion = cur.cstr();
  const connectionId = cur.uint32LE();
  // The salt comes in two halves, the second only from protocol 4.1 on.
  let salt = cur.bytes(8);
  cur.skip(1); // filler
  let capabilities = cur.uint16LE();
  let authPlugin = '';

  if (!cur.atEnd()) {
    cur.skip(3); // default character set and the status flags
    capabilities |= cur.uint16LE() << 16;
    const authDataLength = cur.byte();
    cur.skip(10); // reserved
    // The second half is NUL terminated, so the salt is what precedes it.
    salt = salt.concat(rt.trimTrailingNul(cur.bytes(Math.max(13, authDataLength - 8))));
    if (!cur.atEnd()) authPlugin = cur.cstr();
  }

  return {
    serverVersion: serverVersion,
    connectionId: connectionId,
    capabilities: capabilities >>> 0,
    salt: salt,
    authPlugin: authPlugin,
  };
}

// null is how this says "the server asked for a plugin we cannot answer with",
// which the caller turns into an error naming it.
function authResponse(plugin: string, password: string | undefined, salt: Bytes): Bytes | null {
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

// The 32 bytes every client leads a connection with: the capabilities it
// actually implements, the largest packet it will assemble, the collation, and
// the reserved filler that has to be there for the offsets after it to line up.
function pushClientHeader(out: Bytes, capabilities: number): void {
  rt.pushUint32LE(out, capabilities);
  rt.pushUint32LE(out, MAX_PACKET_SIZE);
  out.push(UTF8MB4_GENERAL_CI);
  for (let i = 0; i < 23; i++) out.push(0);
}

// The SSLRequest packet is exactly those 32 bytes with CLIENT_SSL set. The server
// sends no answer to it, which is precisely why the host cannot negotiate TLS at
// connect time for this protocol — the request bytes belong to MySQL, and the
// switch happens the moment they are written.
function buildSslRequest(capabilities: number): Bytes {
  const out: Bytes = [];
  pushClientHeader(out, capabilities | CLIENT_SSL);
  return out;
}

interface HandshakeOptions {
  capabilities: number;
  username: string;
  authResponse: Bytes;
  database: string;
  authPlugin: string;
}

function buildHandshakeResponse(options: HandshakeOptions): Bytes {
  const out: Bytes = [];
  pushClientHeader(out, options.capabilities);
  rt.pushCString(out, options.username);

  if (options.capabilities & CLIENT_SECURE_CONNECTION) out.push(options.authResponse.length);
  for (let i = 0; i < options.authResponse.length; i++) out.push(options.authResponse[i]);

  if (options.capabilities & CLIENT_CONNECT_WITH_DB) rt.pushCString(out, options.database);
  if (options.capabilities & CLIENT_PLUGIN_AUTH) rt.pushCString(out, options.authPlugin);
  return out;
}

// Returns the sequence number the HandshakeResponse41 must carry, which is 2 once
// an SSLRequest has been read by the server, and the negotiated TLS state so the
// check message can say what it actually proved.
function negotiateTls(
  conn: HostNetConnection,
  capabilities: number,
  config: MysqlConfig,
  target: Target
): { seq: number; tls: HostNetTLSInfo | null } {
  const mode = config.tlsMode || 'off';
  if (mode === 'off') return { seq: 1, tls: null };

  writePacket(conn, 1, buildSslRequest(capabilities));

  const options: HostNetStartTlsOptions = {};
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
  return { seq: 2, tls: rt.startTls(conn, options, 'tlsMode') };
}

// caching_sha2_password full authentication. The server asks for it when its
// cache does not hold the password hash, and it accepts the password over an
// encrypted channel only: cleartext once TLS is up, otherwise RSA-OAEP/SHA-1
// under the public key the server hands out mid-conversation. Every byte of that
// exchange is MySQL's, so the plugin frames it and the host supplies only the
// cipher.
function requestFullAuth(
  conn: HostNetConnection,
  reader: PacketReader,
  packet: Packet,
  salt: Bytes,
  config: MysqlConfig,
  secure: boolean
): void {
  if (secure) {
    writePacket(conn, packet.seq + 1, rt.utf8Encode(String(config.password || '')).concat([0]));
    return;
  }
  rt.requireHostApi(
    typeof host.crypto.rsaEncrypt === 'function',
    'host.crypto.rsaEncrypt',
    'upgrade to bangzi 1.2 or later, or use a mysql_native_password account'
  );

  writePacket(conn, packet.seq + 1, [0x02]); // ask the server for its RSA public key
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

function authenticate(
  conn: HostNetConnection,
  reader: PacketReader,
  greeting: Greeting,
  config: MysqlConfig,
  target: Target
): { tls: HostNetTLSInfo | null; plugin: string } {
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
    CLIENT_PLUGIN_AUTH;
  if (config.database) capabilities |= CLIENT_CONNECT_WITH_DB;

  const negotiated = negotiateTls(conn, capabilities, config, target);
  if (negotiated.tls) capabilities |= CLIENT_SSL;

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
      // AuthSwitchRequest: a different plugin, usually with a fresh salt.
      const cur = rt.createCursor(payload);
      cur.skip(1);
      plugin = cur.cstr();
      salt = rt.trimTrailingNul(cur.bytes(cur.remaining()));
      response = authResponse(plugin, config.password, salt);
      if (response === null) throw new Error('server requested unsupported auth plugin "' + plugin + '"');
      writePacket(conn, packet.seq + 1, response);
      continue;
    }
    if (head === 0x01) {
      if (payload[1] === 0x03) continue; // caching_sha2 fast path succeeded, an OK packet follows
      if (payload[1] === 0x04) {
        requestFullAuth(conn, reader, packet, salt, config, !!negotiated.tls);
        continue;
      }
      throw new Error('unexpected MySQL auth data 0x' + payload[1].toString(16));
    }
    throw new Error('unexpected MySQL packet 0x' + head.toString(16) + ' during authentication');
  }
  throw new Error('MySQL authentication did not converge');
}

function parseColumnName(payload: Bytes): string {
  // catalog, schema, table, org_table — then the name we are after.
  const cur = rt.createCursor(payload);
  for (let i = 0; i < 4; i++) lenstr(cur);
  const name = lenstr(cur);
  // A column definition always ends with its name; 0xfb here is a broken server.
  if (name === null) throw new Error('MySQL column definition carried no name');
  return name;
}

function decodeRow(payload: Bytes, columnCount: number): (string | null)[] {
  const cur = rt.createCursor(payload);
  const row: (string | null)[] = [];
  for (let c = 0; c < columnCount; c++) row.push(lenstr(cur));
  return row;
}

function runQuery(conn: HostNetConnection, reader: PacketReader, sql: string, maxRows: number): QueryResult {
  writePacket(conn, 0, [0x03].concat(rt.utf8Encode(sql)));

  const first = readPacket(reader);
  if (!first) throw new Error('no response to query');
  const head = first.payload[0];
  if (head === 0xff) throw new Error('MySQL error: ' + parseErrorPacket(first.payload));
  if (head === 0x00) return { columns: [], rows: [] };

  const columnCount = lenenc(rt.createCursor(first.payload));
  if (columnCount === null) throw new Error('MySQL result set header carries no column count');
  const columns: string[] = [];
  for (let i = 0; i < columnCount; i++) {
    const column = readPacket(reader);
    if (!column) throw new Error('truncated column definition');
    columns.push(parseColumnName(column.payload));
  }

  // CLIENT_DEPRECATE_EOF is deliberately not requested, so an EOF packet closes the header.
  const afterColumns = readPacket(reader);
  if (!afterColumns) throw new Error('truncated result set header');
  if (afterColumns.payload[0] === 0xff) throw new Error('MySQL error: ' + parseErrorPacket(afterColumns.payload));

  const rows: (string | null)[][] = [];
  for (;;) {
    const packet = readPacket(reader);
    if (!packet) throw new Error('truncated result set');
    // 0xfe starts an EOF packet, or a length-encoded value if the row is long.
    if (packet.payload[0] === 0xff) throw new Error('MySQL error: ' + parseErrorPacket(packet.payload));
    if (packet.payload[0] === 0xfe && packet.payload.length < 9) break;

    rows.push(decodeRow(packet.payload, columnCount));
    if (rows.length > maxRows) {
      throw new Error('query returned more than ' + maxRows + ' rows; use an aggregate or LIMIT query');
    }
  }
  return { columns: columns, rows: rows };
}

function check(ctx: BangziCheckContext): BangziCheckResult {
  const started = host.util.now();
  const config = ((ctx && ctx.config) || {}) as MysqlConfig;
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

const plugin: BangziCheckPlugin = { check: check };

export = plugin;
