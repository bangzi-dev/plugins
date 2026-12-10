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
  const code = Number(first.slice(0, 3));
  if (!/^\d{3}[ -]/.test(first)) throw new Error('invalid SMTP response');
  let text = first.slice(4);
  let line = first;
  while (line.charAt(3) === '-') {
    line = readLine(conn);
    if (!line.startsWith(String(code))) throw new Error('inconsistent SMTP multiline response');
    text += ' ' + line.slice(4);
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
    const hello = command(conn, 'EHLO bangzi', [250]);
    if (config.security === 'starttls') {
      if (hello.toUpperCase().indexOf('STARTTLS') < 0) throw new Error('SMTP server does not advertise STARTTLS');
      command(conn, 'STARTTLS', [220]);
      conn.startTls({ serverName: config.host, timeoutMs: 10000 });
      command(conn, 'EHLO bangzi', [250]);
    }
    if (config.username || config.password) {
      if (!implicit && config.security !== 'starttls') throw new Error('SMTP authentication requires TLS');
      if (!config.username || !config.password) throw new Error('SMTP username and password must both be provided');
      command(conn, 'AUTH PLAIN ' + b64('\x00' + config.username + '\x00' + config.password), [235]);
    }
    command(conn, 'MAIL FROM:<' + config.from + '>', [250]);
    for (const recipient of recipients) command(conn, 'RCPT TO:<' + recipient + '>', [250, 251]);
    command(conn, 'DATA', [354]);
    const message = render(event);
    const data = 'From: <' + config.from + '>\r\nTo: ' + recipients.map((value) => '<' + value + '>').join(', ') + '\r\nSubject: ' + message.subject + '\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n' + message.body.replace(/(^|\r\n)\./g, '$1..').replace(/\r?\n/g, '\r\n') + '\r\n.\r\n';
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
