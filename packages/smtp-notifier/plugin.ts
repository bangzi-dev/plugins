// SMTP notifier using the operator-authorized TCP endpoint.
interface Config { host: string; port: number; security: string; from: string; to: string; username?: string; password?: string }

function readLine(conn: HostNetConnection): string {
  let line = '';
  for (let i = 0; i < 8192; i++) {
    const chunk = conn.read(1);
    if (chunk === null) throw new Error('connection closed while reading SMTP response');
    const byte = host.crypto.base64decode(chunk);
    if (byte === '\n') return line.replace(/\r$/, '');
    line += byte;
  }
  throw new Error('SMTP response line too long');
}

function response(conn: HostNetConnection): { code: number; text: string } {
  const first = readLine(conn);
  const prefix = first.slice(0, 3);
  const code = Number(prefix);
  // A bare reply ("250\r\n") is legal SMTP, as is the usual "250 text".
  if (!/^\d{3}(?:[ -]|$)/.test(first)) throw new Error('invalid SMTP response');
  let text = first.length > 3 ? first.slice(4) : '';
  let line = first;
  while (line.charAt(3) === '-') {
    line = readLine(conn);
    const separator = line.charAt(3);
    if (!line.startsWith(prefix) || (separator !== '-' && separator !== ' ' && line.length !== 3)) {
      throw new Error('inconsistent SMTP multiline response');
    }
    text += ' ' + (line.length > 3 ? line.slice(4) : '');
  }
  return { code, text };
}

function expect(conn: HostNetConnection, accepted: number[]): string {
  const result = response(conn);
  if (accepted.indexOf(result.code) < 0) throw new Error('SMTP server returned ' + result.code + ': ' + result.text);
  return result.text;
}

function command(conn: HostNetConnection, text: string, accepted: number[]): string {
  conn.write(host.crypto.base64encode(text + '\r\n'));
  return expect(conn, accepted);
}

function tryCommand(conn: HostNetConnection, text: string): { code: number; text: string } {
  conn.write(host.crypto.base64encode(text + '\r\n'));
  return response(conn);
}

function utf8Bytes(text: string): string {
  let bytes = '';
  for (let i = 0; i < text.length; i++) {
    let point = text.charCodeAt(i);
    if (point >= 0xd800 && point <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) { point = 0x10000 + ((point - 0xd800) << 10) + low - 0xdc00; i++; }
    }
    if (point < 0x80) bytes += String.fromCharCode(point);
    else if (point < 0x800) bytes += String.fromCharCode(0xc0 | point >> 6, 0x80 | point & 0x3f);
    else if (point < 0x10000) bytes += String.fromCharCode(0xe0 | point >> 12, 0x80 | point >> 6 & 0x3f, 0x80 | point & 0x3f);
    else bytes += String.fromCharCode(0xf0 | point >> 18, 0x80 | point >> 12 & 0x3f, 0x80 | point >> 6 & 0x3f, 0x80 | point & 0x3f);
  }
  return bytes;
}

function b64(text: string): string { return host.crypto.base64encode(utf8Bytes(text)); }

// helloDomain is the name presented in EHLO/HELO: the sender's domain when
// it is a plain hostname, which strict servers expect, else a fixed label.
function helloDomain(config: Config): string {
  const at = config.from.lastIndexOf('@');
  const domain = at >= 0 ? config.from.slice(at + 1) : '';
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(domain) ? domain : 'bangzi';
}

// greet runs EHLO and returns the advertised extensions as received text.
// Servers that refuse EHLO outright get the HELO fallback, which advertises
// nothing — a required STARTTLS then fails below instead of silently
// downgrading to plaintext.
function greet(conn: HostNetConnection, config: Config): string {
  const name = helloDomain(config);
  const ehlo = tryCommand(conn, 'EHLO ' + name);
  if (ehlo.code === 250) return ehlo.text;
  if (ehlo.code === 500 || ehlo.code === 502 || ehlo.code === 504) {
    const helo = tryCommand(conn, 'HELO ' + name);
    if (helo.code === 250) return helo.text;
    throw new Error('SMTP server returned ' + helo.code + ': ' + helo.text);
  }
  throw new Error('SMTP server returned ' + ehlo.code + ': ' + ehlo.text);
}

function extensionTokens(extensions: string): string[] {
  return extensions.toUpperCase().split(/\s+/).filter(Boolean);
}

function hasExtension(extensions: string, name: string): boolean {
  return extensionTokens(extensions).indexOf(name) >= 0;
}

// authMechanisms reads the mechanisms advertised after the AUTH extension
// keyword. The multiline reply is joined with spaces, so only known
// mechanism names are picked out of the token stream.
function authMechanisms(extensions: string): string[] {
  const tokens = extensionTokens(extensions);
  const start = tokens.indexOf('AUTH');
  if (start < 0) return [];
  const known = ['PLAIN', 'LOGIN', 'CRAM-MD5', 'DIGEST-MD5', 'XOAUTH2'];
  const mechanisms: string[] = [];
  for (let i = start + 1; i < tokens.length; i++) {
    if (known.indexOf(tokens[i]) >= 0 && mechanisms.indexOf(tokens[i]) < 0) mechanisms.push(tokens[i]);
  }
  return mechanisms;
}

function authenticate(conn: HostNetConnection, config: Config, extensions: string): void {
  if (!config.username && !config.password) return;
  if (config.security !== 'tls' && config.security !== 'starttls') throw new Error('SMTP authentication requires TLS');
  if (!config.username || !config.password) throw new Error('SMTP username and password must both be provided');
  const mechanisms = authMechanisms(extensions);
  if (mechanisms.indexOf('PLAIN') >= 0) {
    command(conn, 'AUTH PLAIN ' + b64('\x00' + config.username + '\x00' + config.password), [235]);
    return;
  }
  if (mechanisms.indexOf('LOGIN') >= 0) {
    command(conn, 'AUTH LOGIN', [334]);
    command(conn, b64(config.username), [334]);
    command(conn, b64(config.password), [235]);
    return;
  }
  throw new Error('SMTP server does not offer AUTH PLAIN or AUTH LOGIN');
}

// encodeSubject renders a header value: line breaks collapse to a space so a
// monitor name can never inject headers of its own, and non-ASCII text is
// RFC 2047 encoded (split so no encoded-word exceeds 75 characters).
function encodeSubject(subject: string): string {
  const clean = subject.replace(/[\r\n]+/g, ' ').trim();
  if (!/[^\x20-\x7e]/.test(clean)) return clean;
  const words: string[] = [];
  let chunk = '';
  for (let i = 0; i < clean.length;) {
    let units = 1;
    const code = clean.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < clean.length) {
      const low = clean.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) units = 2;
    }
    const ch = clean.slice(i, i + units);
    if (chunk && utf8Bytes(chunk).length + utf8Bytes(ch).length > 45) {
      words.push('=?UTF-8?B?' + b64(chunk) + '?=');
      chunk = '';
    }
    chunk += ch;
    i += units;
  }
  if (chunk) words.push('=?UTF-8?B?' + b64(chunk) + '?=');
  return words.join(' ');
}

// normalizeAndStuff canonicalizes every line ending to CRLF first and only
// then dot-stuffs lines starting with a dot. Stuffing first would let a
// bare-LF ".": line become a real DATA terminator after normalization.
function normalizeAndStuff(body: string): string {
  return body.replace(/\r\n|\r|\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
}

function render(event: BangziEvent): { subject: string; body: string } {
  const monitor = event.monitor || {};
  const check = event.check || {};
  const subject = event.type === 'down' ? '[Bangzi] DOWN: ' + (monitor.name || 'monitor') : event.type === 'test' ? '[Bangzi] Test notification' : '[Bangzi] RECOVERED: ' + (monitor.name || 'monitor');
  const lines = ['Event: ' + event.type, 'Monitor: ' + (monitor.name || ''), 'URL: ' + (monitor.url || ''), 'Status: ' + (check.status || ''), 'Error: ' + (check.error || ''), 'Time: ' + (event.occurredAt || '')];
  if (event.probe) lines.push('Probe: ' + event.probe);
  return { subject: event.type === 'test' ? 'Bangzi 测试通知' : subject, body: event.type === 'test' ? '这是一封 SMTP 测试邮件。' : lines.join('\r\n') };
}

function send(config: Config, event: BangziEvent): void {
  if (!config.host || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('smtp-notifier: valid server host and port are required');
  if (config.security !== 'starttls' && config.security !== 'tls' && config.security !== 'none') throw new Error('smtp-notifier: select a TLS mode');
  if (!config.from || !config.to || /[\r\n<>]/.test(config.from)) throw new Error('smtp-notifier: valid sender and recipient are required');
  const recipients = config.to.split(',').map((value) => value.trim()).filter(Boolean);
  if (recipients.some((value) => /[\r\n<>]/.test(value))) throw new Error('smtp-notifier: recipient address is invalid');
  if (!recipients.length) throw new Error('smtp-notifier: at least one recipient is required');
  const implicit = config.security === 'tls';
  const conn = host.net.connect({ host: config.host, port: config.port, tls: implicit, timeoutMs: 10000 });
  try {
    expect(conn, [220]);
    let extensions = greet(conn, config);
    if (config.security === 'starttls') {
      if (!hasExtension(extensions, 'STARTTLS')) throw new Error('SMTP server does not advertise STARTTLS');
      command(conn, 'STARTTLS', [220]);
      conn.startTls({ serverName: config.host, timeoutMs: 10000 });
      extensions = greet(conn, config);
    }
    authenticate(conn, config, extensions);
    command(conn, 'MAIL FROM:<' + config.from + '>', [250]);
    for (const recipient of recipients) command(conn, 'RCPT TO:<' + recipient + '>', [250, 251]);
    command(conn, 'DATA', [354]);
    const message = render(event);
    const data = 'From: <' + config.from + '>\r\nTo: ' + recipients.map((value) => '<' + value + '>').join(', ') + '\r\nSubject: ' + encodeSubject(message.subject) + '\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n' + normalizeAndStuff(message.body) + '\r\n.\r\n';
    conn.write(b64(data));
    expect(conn, [250]);
    command(conn, 'QUIT', [221]);
  } finally { conn.close(); }
}

const plugin: BangziNotifierPlugin = {
  notify(event, raw) { send(raw as unknown as Config, event); return { ok: true }; },
  test(raw) { send(raw as unknown as Config, { type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() }); return { ok: true, message: 'SMTP test email sent' }; },
};
export = plugin;
