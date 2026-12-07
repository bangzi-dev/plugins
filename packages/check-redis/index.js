// Redis check plugin.
//
// Speaks RESP2 over host.net.connect: it can authenticate (legacy password or
// the ACL `AUTH user pass` form), select a database, PING, and optionally run
// one assertion command. Binary helpers are duplicated on purpose — every
// plugin package has to be a self-contained single file.

const DEFAULT_PORT = 6379;
const MAX_REPLY_BYTES = 65536;

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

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

function pushAscii(out, text) {
  for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i));
}

function encodeCommand(args) {
  const out = [];
  pushAscii(out, '*' + args.length + '\r\n');
  for (let i = 0; i < args.length; i++) {
    const bytes = utf8Encode(String(args[i]));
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
  const rest = utf8Decode(line.slice(1));

  if (prefix === '+') return { type: 'status', value: rest };
  if (prefix === '-') return { type: 'error', value: rest };
  if (prefix === ':') return { type: 'integer', value: parseInt(rest, 10) };
  if (prefix === '$') {
    const length = parseInt(rest, 10);
    if (length < 0) return { type: 'nil', value: null };
    if (length > MAX_REPLY_BYTES) throw new Error('RESP bulk reply of ' + length + ' bytes exceeds the plugin limit');
    const data = reader.readExact(length + 2);
    if (!data) throw new Error('truncated RESP bulk reply');
    return { type: 'bulk', value: utf8Decode(data.slice(0, length)) };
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
  conn.write(b64Encode(encodeCommand(args)));
  const reply = readReply(reader, 0);
  if (reply.type === 'error') throw new Error('Redis error: ' + reply.value);
  return reply;
}

function check(ctx) {
  const started = host.util.now();
  const config = (ctx && ctx.config) || {};
  const target = parseTarget(ctx.target, DEFAULT_PORT);
  const timeoutMs = Math.min(ctx.timeoutMs || 10000, 30000);
  const mode = config.mode === 'assert' ? 'assert' : 'ping';

  if (mode === 'assert' && !config.command) throw new Error('check-redis: command is required in assert mode');

  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs, tls: !!config.tls });
  try {
    const reader = createReader(conn);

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
