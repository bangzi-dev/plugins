// PostgreSQL check plugin.
//
// Speaks the version 3 frontend/backend protocol over host.net.connect: startup
// message, cleartext / MD5 / SCRAM-SHA-256 authentication and the simple query
// protocol. Byte, digest, reader and SCRAM helpers come from
// @bangzi-dev/plugin-runtime; scripts/build.js inlines that package here so the
// shipped index.js stays the single self-contained file the host loads.

import rt = require('@bangzi-dev/plugin-runtime');

type Bytes = number[];
type PacketReader = ReturnType<typeof rt.createReader>;
type Target = ReturnType<typeof rt.parseTarget>;

const DEFAULT_PORT = 5432;
const PROTOCOL_VERSION = 196608; // 3.0
// The SSLRequest carries this code where the protocol version goes, and it is the
// one frontend message with no type byte.
const SSL_REQUEST_CODE = 80877103;

// Mirrors manifest.configSchema: the host validates the shape before a check runs,
// so naming it here is a narrowing rather than a promise, and it is what turns a
// read of a field the schema does not have into a build error.
interface PostgresConfig {
  username?: string;
  password?: string;
  database?: string;
  sslMode?: 'off' | 'require' | 'verify-ca' | 'verify-full';
  sslRootCert?: string;
  sslServerName?: string;
  mode?: 'liveness' | 'assert';
  query?: string;
  expectColumn?: string;
  expectOperator?: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'notEmpty' | 'empty';
  expectValue?: string;
  maxRows?: number;
}

// A row is text in the simple query protocol: the server formats every type, so a
// column arrives as bytes to decode or as nothing at all.
interface QueryResult {
  columns: string[];
  rows: (string | null)[][];
}

// AuthenticationOk is followed by one ParameterStatus per runtime setting the
// server reports — a dozen or more on a default PostgreSQL 17 — then the key
// data and ReadyForQuery, so the startup phase has to be budgeted for far more
// than the three or four authentication messages themselves.
const MAX_AUTH_MESSAGES = 128;

function sendMessage(conn: HostNetConnection, type: string, payload: Bytes): void {
  const out = [type.charCodeAt(0)];
  rt.pushUint32BE(out, payload.length + 4);
  for (let i = 0; i < payload.length; i++) out.push(payload[i]);
  conn.write(rt.base64Encode(out));
}

function sendStartup(conn: HostNetConnection, user: string, database: string): void {
  const params: Bytes = [];
  rt.pushCString(params, 'user');
  rt.pushCString(params, user);
  rt.pushCString(params, 'database');
  rt.pushCString(params, database);
  rt.pushCString(params, 'client_encoding');
  rt.pushCString(params, 'UTF8');
  rt.pushCString(params, 'application_name');
  rt.pushCString(params, 'bangzi');
  params.push(0);

  const out: Bytes = [];
  rt.pushUint32BE(out, params.length + 8);
  rt.pushUint32BE(out, PROTOCOL_VERSION);
  for (let i = 0; i < params.length; i++) out.push(params[i]);
  conn.write(rt.base64Encode(out));
}

// TLS is negotiated before the startup packet, and the server answers with a bare
// byte rather than a message: 'S' to switch, 'N' to refuse. Both sides then speak
// the record layer, and every later message is a normal one.
function negotiateTls(conn: HostNetConnection, config: PostgresConfig, target: Target): HostNetTLSInfo | null {
  const mode = config.sslMode || 'off';
  if (mode === 'off') return null;

  const request: Bytes = [];
  rt.pushUint32BE(request, 8);
  rt.pushUint32BE(request, SSL_REQUEST_CODE);
  conn.write(rt.base64Encode(request));

  // Read it off the connection rather than through createReader: the reader
  // expects a 5-byte message header, and eating this one byte as a type would
  // then misread the four bytes of the real first message as its length.
  const answer = conn.read(1);
  if (answer === null || answer === undefined) throw new Error('connection closed while negotiating TLS');
  if (rt.base64Decode(answer)[0] !== 0x53) {
    throw new Error(
      'PostgreSQL server refused TLS, and sslMode "' +
        mode +
        '" does not allow falling back to plaintext — enable server-side TLS or set sslMode to "off"'
    );
  }

  const options: HostNetStartTlsOptions = {};
  if (mode === 'require') {
    // Encrypts without authenticating the peer, like MySQL's ssl-mode=REQUIRED.
    // A stock server has a self-signed certificate with no way to distribute its
    // CA, so this is the mode that works; the handshake reports verified: false.
    options.skipVerify = true;
  } else {
    if (config.sslRootCert) options.rootPem = rt.normalizePem(config.sslRootCert);
    options.serverName = String(config.sslServerName || target.host);
  }
  return rt.startTls(conn, options, 'sslMode');
}

function readMessage(reader: PacketReader): { type: string; body: Bytes } | null {
  const head = reader.readExact(5);
  if (!head) return null;
  const type = String.fromCharCode(head[0]);
  const length = rt.readUint32BE(head, 1);
  if (length < 4) throw new Error('malformed PostgreSQL message length ' + length);
  const body = reader.readExact(length - 4);
  if (!body) throw new Error('truncated PostgreSQL message "' + type + '"');
  return { type: type, body: body };
}

function parseError(body: Bytes): string {
  const cur = rt.createCursor(body);
  let severity = '';
  let code = '';
  let message = '';
  // One NUL terminated field per single-byte label, and the list ends in a bare NUL.
  while (!cur.atEnd()) {
    const tag = cur.byte();
    if (tag === 0) break;
    const field = String.fromCharCode(tag);
    const value = cur.cstr();
    if (field === 'S') severity = value;
    else if (field === 'C') code = value;
    else if (field === 'M') message = value;
  }
  return (severity ? severity + ': ' : '') + message + (code ? ' (SQLSTATE ' + code + ')' : '');
}

function parseCStrings(bytes: Bytes): string[] {
  const cur = rt.createCursor(bytes);
  const out: string[] = [];
  while (!cur.atEnd()) {
    const value = cur.cstr();
    if (value === '') break;
    out.push(value);
  }
  return out;
}

function md5Password(password: string, user: string, salt: Bytes): string {
  const inner = rt.md5Hex(rt.byteString(rt.utf8Encode(password + user)));
  return 'md5' + rt.md5Hex(rt.byteString(rt.utf8Encode(inner).concat(salt)));
}

// The two nonces have to survive from the SASLInitialResponse to the final
// exchange, and the server signature is absent until the server's last message
// fills it — a plain null there would say it never moves.
interface ScramFlow {
  clientNonce: string;
  clientFirstBare: string;
  serverSignature: Bytes | null;
}

function authenticate(conn: HostNetConnection, reader: PacketReader, config: PostgresConfig): void {
  const user = String(config.username);
  const database = config.database ? String(config.database) : 'postgres';
  const password = config.password ? String(config.password) : '';
  const scram: ScramFlow = { clientNonce: '', clientFirstBare: '', serverSignature: null };

  sendStartup(conn, user, database);

  for (let round = 0; round < MAX_AUTH_MESSAGES; round++) {
    const message = readMessage(reader);
    if (!message) throw new Error('connection closed during authentication');

    if (message.type === 'E') throw new Error('PostgreSQL error: ' + parseError(message.body));
    if (message.type === 'S' || message.type === 'K' || message.type === 'N') continue;
    // ReadyForQuery ends the startup phase; the query phase starts after it.
    if (message.type === 'Z') return;

    if (message.type !== 'R') throw new Error('unexpected PostgreSQL message "' + message.type + '" during authentication');

    const code = rt.readInt32BE(message.body, 0);
    if (code === 0) continue; // AuthenticationOk, parameters and ReadyForQuery follow

    if (code === 3) {
      sendMessage(conn, 'p', rt.utf8Encode(password).concat([0]));
      continue;
    }
    if (code === 5) {
      const salt = message.body.slice(4, 8);
      sendMessage(conn, 'p', rt.utf8Encode(md5Password(password, user, salt)).concat([0]));
      continue;
    }
    if (code === 10) {
      const mechanisms = parseCStrings(message.body.slice(4));
      if (mechanisms.indexOf('SCRAM-SHA-256') < 0) {
        throw new Error('server offered no supported SASL mechanism (' + mechanisms.join(', ') + ')');
      }
      // The username was already sent in the startup packet and PostgreSQL
      // ignores the SASL one, so it is left empty like libpq does.
      scram.clientNonce = rt.scramNonce();
      scram.clientFirstBare = 'n=,r=' + scram.clientNonce;
      const clientFirst = 'n,,' + scram.clientFirstBare;
      const payload: Bytes = [];
      rt.pushCString(payload, 'SCRAM-SHA-256');
      const clientFirstBytes = rt.utf8Encode(clientFirst);
      rt.pushUint32BE(payload, clientFirstBytes.length);
      for (let i = 0; i < clientFirstBytes.length; i++) payload.push(clientFirstBytes[i]);
      sendMessage(conn, 'p', payload);
      continue;
    }
    if (code === 11) {
      const serverFirst = rt.utf8Decode(message.body.slice(4));
      const final = rt.scramFinal(scram, serverFirst, password);
      scram.serverSignature = final.serverSignature;
      sendMessage(conn, 'p', rt.utf8Encode(final.withoutProof + ',p=' + rt.base64Encode(final.clientProof)));
      continue;
    }
    if (code === 12) {
      const fields = rt.parseScram(rt.utf8Decode(message.body.slice(4)));
      if (rt.hexEncode(rt.base64Decode(fields.v || '')) !== rt.hexEncode(scram.serverSignature || [])) {
        throw new Error('SCRAM server signature mismatch');
      }
      continue;
    }
    throw new Error('unsupported PostgreSQL authentication method ' + code);
  }
  throw new Error('PostgreSQL authentication did not converge after ' + MAX_AUTH_MESSAGES + ' messages');
}

// The wire integers here are big-endian, unlike the MySQL and MongoDB protocols,
// so the cursor methods that say so are load-bearing.
function parseRowDescription(body: Bytes): string[] {
  const cur = rt.createCursor(body);
  const names: string[] = [];
  const count = cur.uint16BE();
  for (let i = 0; i < count; i++) {
    names.push(cur.cstr());
    cur.skip(18); // table oid, column no, type oid, type size, type modifier, format
  }
  return names;
}

function parseDataRow(body: Bytes): (string | null)[] {
  const cur = rt.createCursor(body);
  const row: (string | null)[] = [];
  const count = cur.uint16BE();
  for (let i = 0; i < count; i++) {
    // A length of -1 is how a NULL arrives: there are no bytes to read for it.
    const length = cur.int32BE();
    row.push(length < 0 ? null : cur.text(length));
  }
  return row;
}

function runQuery(conn: HostNetConnection, reader: PacketReader, sql: string, maxRows: number): QueryResult {
  sendMessage(conn, 'Q', rt.utf8Encode(sql).concat([0]));

  let columns: string[] = [];
  const rows: (string | null)[][] = [];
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

function check(ctx: BangziCheckContext): BangziCheckResult {
  const started = host.util.now();
  const config = ((ctx && ctx.config) || {}) as PostgresConfig;
  const target = rt.parseTarget(ctx.target, DEFAULT_PORT);
  const timeoutMs = rt.clampTimeoutMs(ctx);
  const mode = config.mode === 'assert' ? 'assert' : 'liveness';
  const maxRows = Math.min(Number(config.maxRows) || 10, rt.MAX_ROWS_LIMIT);

  if (!config.username) throw new Error('check-postgres: username is required');
  if (mode === 'assert' && !config.query) throw new Error('check-postgres: query is required in assert mode');

  // Always plain at dial: PostgreSQL asks for TLS itself, as its first message,
  // so the host cannot have wrapped the socket before this plugin wrote it.
  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs });
  try {
    const tls = negotiateTls(conn, config, target);
    const reader = rt.createReader(conn);
    authenticate(conn, reader, config);

    const sql = mode === 'assert' ? String(config.query) : 'SELECT 1';
    const result = runQuery(conn, reader, sql, maxRows);
    const overTls = tls ? ' over ' + tls.version + (tls.verified ? '' : ' (certificate not verified)') : '';

    if (mode === 'liveness') {
      return {
        ok: true,
        latencyMs: host.util.now() - started,
        message: 'authenticated to ' + (config.database ? String(config.database) : 'postgres') + ' and ran SELECT 1' + overTls,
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
