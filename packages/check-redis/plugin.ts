// Redis check plugin.
//
// Speaks RESP2 over host.net.connect: it can authenticate (legacy password or
// the ACL `AUTH user pass` form), select a database, PING, and optionally run
// one assertion command. Byte, reader and target helpers come from
// @bangzi-dev/plugin-runtime, which scripts/build.js inlines into index.js.
//
// Written as TypeScript against `import = require`, which is the form a CommonJS
// dependency takes: the sandbox has no module loader, so the bundler has to
// resolve and inline this itself rather than leave an import behind.

import rt = require('@bangzi-dev/plugin-runtime');

type Bytes = number[];
type PacketReader = ReturnType<typeof rt.createReader>;
type Target = ReturnType<typeof rt.parseTarget>;

const DEFAULT_PORT = 6379;
const MAX_REPLY_BYTES = 65536;

// Mirrors manifest.configSchema. The host validates the shape before a check runs,
// so reading it here is a narrowing, not a promise.
interface RedisConfig {
  username?: string;
  password?: string;
  database?: number | string;
  tlsMode?: 'off' | 'required' | 'verify-ca' | 'verify-full';
  tlsRootCert?: string;
  tlsServerName?: string;
  mode?: 'ping' | 'assert';
  command?: string;
  expectReply?: string;
}

// A RESP reply, flattened: the server only ever sends these six shapes.
interface Reply {
  type: 'status' | 'error' | 'integer' | 'bulk' | 'nil' | 'array';
  value: string | number | null | Reply[];
}

function pushAscii(out: Bytes, text: string): void {
  for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i));
}

function encodeCommand(args: unknown[]): Bytes {
  const out: Bytes = [];
  pushAscii(out, '*' + args.length + '\r\n');
  for (let i = 0; i < args.length; i++) {
    const bytes = rt.utf8Encode(String(args[i]));
    pushAscii(out, '$' + bytes.length + '\r\n');
    for (let j = 0; j < bytes.length; j++) out.push(bytes[j]);
    pushAscii(out, '\r\n');
  }
  return out;
}

function readLine(reader: PacketReader): Bytes {
  const out: Bytes = [];
  for (;;) {
    const byte = reader.readExact(1);
    if (!byte) throw new Error('connection closed while reading a RESP line');
    if (byte[0] === 13) {
      const lf = reader.readExact(1);
      if (!lf || lf[0] !== 10) throw new Error('malformed RESP line ending');
      return out;
    }
    out.push(byte[0]);
  }
}

function readReply(reader: PacketReader, depth: number): Reply {
  if (depth > 8) throw new Error('RESP reply is nested too deeply');
  const line = readLine(reader);
  if (line.length === 0) throw new Error('empty RESP reply line');

  const prefix = String.fromCharCode(line[0]);
  const rest = rt.utf8Decode(line.slice(1));

  if (prefix === '+') return { type: 'status', value: rest };
  if (prefix === '-') return { type: 'error', value: rest };
  if (prefix === ':') return { type: 'integer', value: parseInt(rest, 10) };
  if (prefix === '$') {
    const length = parseInt(rest, 10);
    if (length < 0) return { type: 'nil', value: null };
    if (length > MAX_REPLY_BYTES) throw new Error('RESP bulk reply of ' + length + ' bytes exceeds the plugin limit');
    const data = reader.readExact(length + 2);
    if (!data) throw new Error('truncated RESP bulk reply');
    return { type: 'bulk', value: rt.utf8Decode(data.slice(0, length)) };
  }
  if (prefix === '*') {
    const count = parseInt(rest, 10);
    if (count < 0) return { type: 'nil', value: null };
    if (count > 1000) throw new Error('RESP array reply of ' + count + ' items exceeds the plugin limit');
    const items: Reply[] = [];
    for (let i = 0; i < count; i++) items.push(readReply(reader, depth + 1));
    return { type: 'array', value: items };
  }
  throw new Error('unsupported RESP type "' + prefix + '"');
}

function renderReply(reply: Reply): string {
  if (reply.type === 'nil') return '';
  if (reply.type === 'integer') return String(reply.value);
  if (reply.type === 'array') {
    const items = reply.value as Reply[];
    const parts: string[] = [];
    for (let i = 0; i < items.length; i++) parts.push(renderReply(items[i]));
    return parts.join(',');
  }
  return String(reply.value);
}

function command(conn: HostNetConnection, reader: PacketReader, args: unknown[]): Reply {
  conn.write(rt.base64Encode(encodeCommand(args)));
  const reply = readReply(reader, 0);
  if (reply.type === 'error') throw new Error('Redis error: ' + String(reply.value));
  return reply;
}

// A tls:// redis listener switches to TLS before the first protocol byte, but the
// host only accepts a CA bundle and a server name on the upgrade call, so the
// plugin dials plaintext and upgrades immediately. Nothing has been written yet,
// so the client still speaks first, which is what the listener expects, and AUTH
// goes over the encrypted record layer rather than in front of it.
function negotiateTls(conn: HostNetConnection, config: RedisConfig, target: Target): HostNetTLSInfo | null {
  const mode = config.tlsMode || 'off';
  if (mode === 'off') return null;

  const options: HostNetStartTlsOptions = {};
  if (mode === 'required') {
    // Encryption without authentication: a private deployment with no
    // distribution channel for its CA still gets an encrypted probe.
    options.skipVerify = true;
  } else {
    // The host always checks the name it verifies against, so verify-ca cannot
    // mean "chain only" here — it behaves as verify-full, as in check-mysql.
    if (config.tlsRootCert) options.rootPem = rt.normalizePem(config.tlsRootCert);
    options.serverName = String(config.tlsServerName || target.host);
  }
  return rt.startTls(conn, options, 'tlsMode');
}

function check(ctx: BangziCheckContext): BangziCheckResult {
  const started = host.util.now();
  const config = ((ctx && ctx.config) || {}) as RedisConfig;
  const target = rt.parseTarget(ctx.target, DEFAULT_PORT);
  const timeoutMs = rt.clampTimeoutMs(ctx);
  const mode = config.mode === 'assert' ? 'assert' : 'ping';

  if (mode === 'assert' && !config.command) throw new Error('check-redis: command is required in assert mode');

  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs });
  try {
    const tls = negotiateTls(conn, config, target);
    const overTls = tls ? ' over ' + tls.version + (tls.verified ? '' : ' (certificate not verified)') : '';
    // The reply cap already bounds one bulk string; the two trailing CRLF bytes
    // are part of the same read, so the reader gets the room to finish it.
    const reader = rt.createReader(conn, { maxBufferBytes: MAX_REPLY_BYTES + 2 });

    if (config.password || config.username) {
      // Redis 6 ACLs need `AUTH user pass`; older servers only accept `AUTH pass`.
      const args = config.username ? ['AUTH', String(config.username), String(config.password || '')] : ['AUTH', String(config.password)];
      command(conn, reader, args);
    }
    if (config.database !== undefined && config.database !== null && config.database !== '') {
      command(conn, reader, ['SELECT', String(config.database)]);
    }

    if (mode === 'ping') {
      const reply = command(conn, reader, ['PING']);
      const text = renderReply(reply);
      return {
        ok: text.toUpperCase() === 'PONG',
        latencyMs: host.util.now() - started,
        message: 'PING answered ' + text + overTls,
      };
    }

    const args = String(config.command).split(/\s+/);
    const cleaned: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== '') cleaned.push(args[i]);
    }
    const reply = command(conn, reader, cleaned);
    const actual = renderReply(reply);
    const expected = config.expectReply === undefined || config.expectReply === null ? '' : String(config.expectReply);
    const ok = actual === expected;
    return {
      ok: ok,
      latencyMs: host.util.now() - started,
      message: (ok ? 'assertion passed: ' : 'assertion failed: ') + cleaned.join(' ') + ' = ' + actual + ' (expected ' + expected + ')' + overTls,
    };
  } finally {
    conn.close();
  }
}

const plugin: BangziCheckPlugin = { check: check };

export = plugin;
