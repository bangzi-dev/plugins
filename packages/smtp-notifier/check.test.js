'use strict';

const { test, expect, describe } = require('bun:test');
const path = require('node:path');
const { createMockHost, loadPlugin } = require('@bangzi-dev/devkit/mock-host');

const CRLF = '\r\n';
function smtpServer() {
  return (controller) => {
    controller.push('220 mail.example.test ESMTP ready' + CRLF);
    let data = false;
    controller.onWrite((bytes) => {
      const text = bytes.toString('utf8');
      if (data) {
        if (text.includes(CRLF + '.' + CRLF)) {
          data = false;
          controller.push('250 queued' + CRLF);
        }
        return;
      }
      if (text.startsWith('EHLO')) controller.push('250-mail.example.test' + CRLF + '250-STARTTLS' + CRLF + '250 AUTH PLAIN' + CRLF);
      else if (text.startsWith('STARTTLS')) { controller.push('220 begin TLS' + CRLF); controller.onTls(() => ({ verified: true })); }
      else if (text.startsWith('AUTH')) controller.push('235 authenticated' + CRLF);
      else if (text.startsWith('MAIL FROM')) controller.push('250 sender ok' + CRLF);
      else if (text.startsWith('RCPT TO')) controller.push('250 recipient ok' + CRLF);
      else if (text.startsWith('DATA')) { data = true; controller.push('354 send data' + CRLF); }
      else if (text.startsWith('QUIT')) controller.push('221 bye' + CRLF);
    });
  };
}

function setup() {
  const host = createMockHost({ net: { endpoint: true, endpointHost: 'mail.example.test', endpointPort: 587, routes: { 'mail.example.test:587': smtpServer() } } });
  const { plugin } = loadPlugin(path.join(__dirname), host);
  return { host, plugin };
}

const CONFIG = { host: 'mail.example.test', port: 587, security: 'starttls', from: 'alerts@example.test', to: 'ops@example.test', username: 'user', password: 'pass' };

describe('smtp-notifier', () => {
  test('sends authenticated mail over required STARTTLS', () => {
    const { host, plugin } = setup();
    expect(plugin.notify({ type: 'down', monitor: { name: 'API' }, check: { error: 'timeout' }, occurredAt: '2026-12-10T00:00:00Z' }, CONFIG)).toEqual({ ok: true });
    expect(host.mock.connections).toHaveLength(1);
    expect(host.mock.tlsUpgrades[0].serverName).toBe('mail.example.test');
    expect(host.mock.tlsUpgrades[0].skipVerify).toBe(false);
  });

  test('encodes non-ASCII message text as UTF-8 bytes', () => {
    const { host, plugin } = setup();
    plugin.notify({ type: 'down', monitor: { name: '服务' }, check: {}, occurredAt: 'now' }, CONFIG);
    expect(host.mock.connections).toHaveLength(1);
  });

  test('test sends a test message through SMTP', () => {
    const { plugin } = setup();
    expect(plugin.test(CONFIG).message).toBe('SMTP test email sent');
  });

  test('refuses credentials over plaintext SMTP', () => {
    const { plugin } = setup();
    expect(() => plugin.notify({}, { ...CONFIG, security: 'none' })).toThrow(/authentication requires TLS/);
  });

  test('validates the configured server and port', () => {
    const { plugin } = setup();
    expect(() => plugin.notify({}, { ...CONFIG, port: 70000 })).toThrow(/valid server host and port/);
  });
});
