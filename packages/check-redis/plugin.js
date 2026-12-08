// Redis check plugin.
//
// Speaks RESP2 over host.net.connect: it can authenticate (legacy password or
// the ACL `AUTH user pass` form), select a database, PING, and optionally run
// one assertion command. Byte, reader and target helpers come from
// @bangzi-dev/plugin-runtime, which scripts/build.js inlines into index.js.

const rt = require('@bangzi-dev/plugin-runtime');

const DEFAULT_PORT = 6379;
const MAX_REPLY_BYTES = 65536;

function pushAscii(out, text) {
  for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i));
}

function encodeCommand(args) {
  const out = [];
  pushAscii(out, '*' + args.length + '\r\n');
  for (let i = 0; i < args.length; i++) {
    const bytes = rt.utf8Encode(String(args[i]));
    pushAscii(out, '$' + bytes.length + '\r\n');
    for (let j = 0; j < bytes.length; j++) out.push(bytes[j]);
    pushAscii(out, '\r\n');
  }
  return out;
}

function readLine(reader) {
  const out = [];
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

function readReply(reader, depth) {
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
    const items = [];
    for (let i = 0; i < count; i++) items.push(readReply(reader, depth + 1));
    return { type: 'array', value: items };
  }
  throw new Error('unsupported RESP type "' + prefix + '"');
}

function renderReply(reply) {
  if (reply.type === 'nil') return '';
  if (reply.type === 'integer') return String(reply.value);
  if (reply.type === 'array') {
    const parts = [];
    for (let i = 0; i < reply.value.length; i++) parts.push(renderReply(reply.value[i]));
    return parts.join(',');
  }
  return String(reply.value);
}

function command(conn, reader, args) {
  conn.write(rt.base64Encode(encodeCommand(args)));
  const reply = readReply(reader, 0);
  if (reply.type === 'error') throw new Error('Redis error: ' + reply.value);
  return reply;
}

function check(ctx) {
  const started = host.util.now();
  const config = (ctx && ctx.config) || {};
  const target = rt.parseTarget(ctx.target, DEFAULT_PORT);
  const timeoutMs = rt.clampTimeoutMs(ctx);
  const mode = config.mode === 'assert' ? 'assert' : 'ping';

  if (mode === 'assert' && !config.command) throw new Error('check-redis: command is required in assert mode');

  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs, tls: !!config.tls });
  try {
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
        message: 'PING answered ' + text,
      };
    }

    const args = String(config.command).split(/\s+/);
    const cleaned = [];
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
      message: (ok ? 'assertion passed: ' : 'assertion failed: ') + cleaned.join(' ') + ' = ' + actual + ' (expected ' + expected + ')',
    };
  } finally {
    conn.close();
  }
}

module.exports = { check: check };
