'use strict';

const { test, expect, describe } = require('bun:test');
const path = require('node:path');
const { createMockHost, loadPlugin } = require('@bangzi-dev/devkit/mock-host');

const CRLF = '\r\n';

// A scripted SMTP server. `capture` collects every decoded client write in
// order, so tests can assert on the exact wire bytes the plugin produced.
function smtpServer(options) {
  const opts = options || {};
  const capture = opts.capture || [];
  const ehloCode = opts.ehloCode || 250;
  const auth = opts.auth === undefined ? 'PLAIN' : opts.auth;
  const bareCodes = !!opts.bareCodes;
  return (controller) => {
    controller.push('220 mail.example.test ESMTP ready' + CRLF);
    let data = false;
    let authStep = 0;
    controller.onWrite((bytes) => {
      const text = bytes.toString('utf8');
      capture.push(text);
      if (data) {
        if (text.includes(CRLF + '.' + CRLF)) {
          data = false;
          controller.push('250 queued' + CRLF);
        }
        return;
      }
      if (text.startsWith('EHLO')) {
        if (ehloCode !== 250) {
          controller.push(ehloCode + ' command unrecognized' + CRLF);
          return;
        }
        if (opts.ehloLines) {
          controller.push(opts.ehloLines.join(CRLF) + CRLF);
          return;
        }
        const lines = ['250-mail.example.test'];
        if (opts.starttls !== false) lines.push('250-STARTTLS');
        lines.push(auth ? '250 AUTH ' + auth : '250 HELP');
        if (bareCodes) lines[lines.length - 1] = '250';
        controller.push(lines.join(CRLF) + CRLF);
      } else if (text.startsWith('HELO')) {
        controller.push('250 mail.example.test' + CRLF);
      } else if (text.startsWith('STARTTLS')) {
        controller.push('220 begin TLS' + CRLF);
        controller.onTls(() => ({ verified: true }));
      } else if (text.startsWith('AUTH LOGIN')) {
        authStep = 1;
        controller.push('334 VXNlcm5hbWU6' + CRLF);
      } else if (authStep === 1) {
        authStep = 2;
        controller.push('334 UGFzc3dvcmQ6' + CRLF);
      } else if (authStep === 2) {
        authStep = 0;
        controller.push('235 authenticated' + CRLF);
      } else if (text.startsWith('AUTH')) {
        controller.push('235 authenticated' + CRLF);
      } else if (text.startsWith('MAIL FROM')) {
        controller.push('250 sender ok' + CRLF);
      } else if (text.startsWith('RCPT TO')) {
        controller.push('250 recipient ok' + CRLF);
      } else if (text.startsWith('DATA')) {
        data = true;
        controller.push('354 send data' + CRLF);
      } else if (text.startsWith('QUIT')) {
        controller.push(bareCodes ? '221' + CRLF : '221 bye' + CRLF);
      }
    });
  };
}

function setup(options) {
  const capture = [];
  const host = createMockHost({
    net: {
      endpoint: true,
      endpointHost: 'mail.example.test',
      endpointPort: 587,
      routes: { 'mail.example.test:587': smtpServer(Object.assign({}, options, { capture })) },
    },
  });
  const { plugin } = loadPlugin(path.join(__dirname), host);
  return { host, plugin, capture };
}

const CONFIG = { host: 'mail.example.test', port: 587, security: 'starttls', from: 'alerts@example.test', to: 'ops@example.test', username: 'user', password: 'pass' };

// The full DATA payload (headers + body) the plugin wrote, decoded.
function dataPayload(capture) {
  const entry = capture.find((chunk) => chunk.includes('From: <'));
  if (!entry) throw new Error('no DATA payload in capture: ' + JSON.stringify(capture));
  return entry;
}

function decodeEncodedWords(subject) {
  // Adjacent encoded-words form one byte stream: browsers and mail clients
  // concatenate the decoded bytes before interpreting the charset, so decode
  // the concatenation rather than each word in isolation.
  const words = subject.match(/=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/g) || [];
  return Buffer.concat(words.map((word) => Buffer.from(word.slice('=?UTF-8?B?'.length, -2), 'base64'))).toString('utf8');
}

describe('smtp-notifier', () => {
  test('sends authenticated mail over required STARTTLS', () => {
    const { host, plugin } = setup();
    expect(plugin.notify({ type: 'down', monitor: { name: 'API' }, check: { error: 'timeout' }, occurredAt: '2026-12-10T00:00:00Z' }, CONFIG)).toEqual({ ok: true });
    expect(host.mock.connections).toHaveLength(1);
    expect(host.mock.tlsUpgrades[0].serverName).toBe('mail.example.test');
    expect(host.mock.tlsUpgrades[0].skipVerify).toBe(false);
  });

  test('encodes non-ASCII message text as UTF-8 bytes', () => {
    const { host, plugin, capture } = setup();
    plugin.notify({ type: 'down', monitor: { name: '服务' }, check: {}, occurredAt: 'now' }, CONFIG);
    expect(host.mock.connections).toHaveLength(1);
    expect(dataPayload(capture)).toContain('服务');
  });

  test('test sends a test message through SMTP', () => {
    const { plugin } = setup();
    expect(plugin.test(CONFIG).message).toBe('SMTP test email sent');
  });

  test('refuses credentials over plaintext SMTP before connecting', () => {
    const { host, plugin, capture } = setup();
    expect(() => plugin.notify({}, { ...CONFIG, security: 'none' })).toThrow(/authentication requires TLS/);
    // Failing before the dial matters: on an implicit-TLS port a plaintext
    // connect deadlocks against the server's TLS handshake until it times
    // out, which looks to the operator like a hang instead of this error.
    expect(host.mock.connections).toHaveLength(0);
    expect(capture.join('')).not.toContain('AUTH');
  });

  test('refuses a lone username or password before connecting', () => {
    const { host, plugin } = setup();
    expect(() => plugin.notify({}, { ...CONFIG, password: undefined })).toThrow(/username and password must both be provided/);
    expect(host.mock.connections).toHaveLength(0);
  });

  test('validates the configured server and port', () => {
    const { plugin } = setup();
    expect(() => plugin.notify({}, { ...CONFIG, port: 70000 })).toThrow(/valid server host and port/);
  });

  test('rejects a sender address carrying a line break', () => {
    const { plugin } = setup();
    expect(() => plugin.notify({}, { ...CONFIG, from: 'a@example.test>\r\nRCPT TO:<victim@evil.test' })).toThrow(/valid sender and recipient/);
  });

  test('a CRLF in the monitor name cannot inject mail headers', () => {
    const { plugin, capture } = setup();
    plugin.notify(
      { type: 'down', monitor: { name: 'API\r\nBcc: victim@evil.test' }, check: { error: 'x' }, occurredAt: 'now' },
      CONFIG
    );
    const headers = dataPayload(capture).split(CRLF + CRLF)[0];
    // No injected header line: the address text may remain as inert words
    // inside the single sanitized Subject line, but never as its own header.
    expect(headers.split(CRLF).some((line) => line.startsWith('Bcc:'))).toBe(false);
    expect(headers.split(CRLF).filter((line) => line.startsWith('Subject:'))).toHaveLength(1);
  });

  test('a bare-LF dot line in the body is stuffed, not a DATA terminator', () => {
    const { plugin, capture } = setup();
    plugin.notify(
      { type: 'down', monitor: { name: 'API' }, check: { error: 'boom\n.\nRCPT TO:<victim@evil.test>' }, occurredAt: 'now' },
      CONFIG
    );
    const payload = dataPayload(capture);
    // The injected terminator must have become a stuffed ".." body line...
    expect(payload).toContain(CRLF + '..' + CRLF + 'RCPT TO:<victim@evil.test>');
    // ...so the only real terminator on the wire is the genuine final one.
    expect(payload.split(CRLF + '.' + CRLF)).toHaveLength(2);
  });

  test('a CRLF dot line in the body stays stuffed', () => {
    const { plugin, capture } = setup();
    plugin.notify(
      { type: 'down', monitor: { name: 'API' }, check: { error: 'boom\r\n.\r\ninjected' }, occurredAt: 'now' },
      CONFIG
    );
    const payload = dataPayload(capture);
    expect(payload).toContain(CRLF + '..' + CRLF + 'injected');
    expect(payload.split(CRLF + '.' + CRLF)).toHaveLength(2);
  });

  test('non-ASCII subjects are RFC 2047 encoded', () => {
    const { plugin, capture } = setup();
    const name = '服务监控 down';
    plugin.notify({ type: 'down', monitor: { name }, check: {}, occurredAt: 'now' }, CONFIG);
    const subjectLine = dataPayload(capture).split(CRLF).find((line) => line.startsWith('Subject:'));
    expect(subjectLine).toMatch(/^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    expect(decodeEncodedWords(subjectLine.slice('Subject: '.length))).toBe('[Bangzi] DOWN: ' + name);
  });

  test('long non-ASCII subjects split into multiple encoded-words', () => {
    const { plugin, capture } = setup();
    const name = '服务监控'.repeat(20);
    plugin.notify({ type: 'down', monitor: { name }, check: {}, occurredAt: 'now' }, CONFIG);
    const subjectLine = dataPayload(capture).split(CRLF).find((line) => line.startsWith('Subject:'));
    const words = subjectLine.slice('Subject: '.length).split(' ');
    expect(words.length).toBeGreaterThan(1);
    for (const word of words) expect(word.length).toBeLessThanOrEqual(75);
    expect(decodeEncodedWords(subjectLine.slice('Subject: '.length))).toBe('[Bangzi] DOWN: ' + name);
  });

  test('long subjects round-trip even when a chunk boundary splits a character', () => {
    const { plugin, capture } = setup();
    // The one-byte 'x' shifts the Chinese text so a 45-byte chunk boundary
    // lands inside a character; the concatenated byte stream must still
    // decode to the original subject.
    const name = 'x' + '服务监控'.repeat(20);
    plugin.notify({ type: 'down', monitor: { name }, check: {}, occurredAt: 'now' }, CONFIG);
    const subjectLine = dataPayload(capture).split(CRLF).find((line) => line.startsWith('Subject:'));
    for (const word of subjectLine.slice('Subject: '.length).split(' ')) expect(word.length).toBeLessThanOrEqual(75);
    expect(decodeEncodedWords(subjectLine.slice('Subject: '.length))).toBe('[Bangzi] DOWN: ' + name);
  });

  test('accepts the legacy AUTH=PLAIN advertisement form', () => {
    const { plugin, capture } = setup({
      ehloLines: ['250-mail.example.test', '250-STARTTLS', '250 AUTH=PLAIN'],
    });
    expect(plugin.notify({ type: 'down', monitor: { name: 'API' }, check: {}, occurredAt: 'now' }, CONFIG)).toEqual({ ok: true });
    expect(capture.join('')).toContain('AUTH PLAIN ');
  });

  test('reads AUTH advertised on a continuation line', () => {
    const { plugin } = setup({
      ehloLines: ['250-mail.example.test', '250-STARTTLS', '250-AUTH PLAIN', '250 HELP'],
    });
    expect(plugin.notify({ type: 'down', monitor: { name: 'API' }, check: {}, occurredAt: 'now' }, CONFIG)).toEqual({ ok: true });
  });

  test('falls back to AUTH LOGIN when PLAIN is not advertised', () => {
    const { plugin, capture } = setup({ auth: 'LOGIN' });
    expect(plugin.notify({ type: 'down', monitor: { name: 'API' }, check: {}, occurredAt: 'now' }, CONFIG)).toEqual({ ok: true });
    const wire = capture.join('');
    expect(wire).toContain('AUTH LOGIN' + CRLF);
    expect(wire).toContain(Buffer.from('user').toString('base64') + CRLF);
    expect(wire).toContain(Buffer.from('pass').toString('base64') + CRLF);
  });

  test('refuses to authenticate when the server offers no AUTH mechanism', () => {
    const { plugin, capture } = setup({ auth: '' });
    expect(() => plugin.notify({ type: 'down', monitor: { name: 'API' }, check: {}, occurredAt: 'now' }, CONFIG)).toThrow(/does not offer AUTH/);
    expect(capture.join('')).not.toContain('MAIL FROM');
  });

  test('STARTTLS must be advertised as its own extension, not a substring', () => {
    const { plugin, capture } = setup({
      ehloLines: ['250-mail.example.test', '250-XSTARTTLS', '250 AUTH PLAIN'],
    });
    expect(() => plugin.notify({ type: 'down', monitor: { name: 'API' }, check: {}, occurredAt: 'now' }, CONFIG)).toThrow(/does not advertise STARTTLS/);
    expect(capture.join('')).not.toContain('AUTH');
  });

  test('accepts bare three-digit replies', () => {
    const { plugin } = setup({ bareCodes: true, auth: '' });
    const config = { ...CONFIG, security: 'none', username: undefined, password: undefined };
    expect(plugin.notify({ type: 'down', monitor: { name: 'API' }, check: {}, occurredAt: 'now' }, config)).toEqual({ ok: true });
  });

  test('falls back to HELO when EHLO is refused', () => {
    const { plugin, capture } = setup({ ehloCode: 500 });
    const config = { ...CONFIG, security: 'none', username: undefined, password: undefined };
    expect(plugin.notify({ type: 'down', monitor: { name: 'API' }, check: {}, occurredAt: 'now' }, config)).toEqual({ ok: true });
    expect(capture[0]).toContain('EHLO ');
    expect(capture.join('')).toContain('HELO ');
  });

  test('introduces itself with the sender domain', () => {
    const { plugin, capture } = setup();
    plugin.notify(
      { type: 'down', monitor: { name: 'API' }, check: {}, occurredAt: 'now' },
      { ...CONFIG, from: 'alerts@mail.example.test' }
    );
    expect(capture[0]).toBe('EHLO mail.example.test' + CRLF);
  });
});
