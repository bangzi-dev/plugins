'use strict';

const { test, expect, describe } = require('bun:test');

const { createMockHost, loadPlugin } = require('@bangzi-dev/devkit/mock-host');
const servers = require('@bangzi-dev/devkit/fake-servers');

// The entry here is the generated index.js, so a fresh checkout has to run
// `bun run build check-mongodb` before this file can load anything.
function checkWith(target, config, route, timeoutMs) {
  const host = createMockHost({ net: { routes: { [target]: route } } });
  const { plugin } = loadPlugin(__dirname, host);
  return { result: plugin.check({ target: target, config: config, timeoutMs: timeoutMs || 5000 }), host: host };
}

describe('check-mongodb', () => {
  test('hello + ping without authentication', () => {
    const { result } = checkWith('127.0.0.1:27017', {}, servers.mongoServer({}));
    expect(result.ok).toBe(true);
    expect(result.message).toContain('hello + ping ok');
    expect(result.message).toContain('maxWireVersion 21');
    expect(result.message).toContain('unauthenticated');
  });

  test('SCRAM-SHA-256 authentication before ping', () => {
    const { result } = checkWith(
      '127.0.0.1:27017',
      { username: 'bangzi', password: 's3cret', authSource: 'admin' },
      servers.mongoServer({ password: 's3cret' })
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('authenticated as bangzi');
  });

  test('a wrong password fails the check', () => {
    expect(() =>
      checkWith('127.0.0.1:27017', { username: 'bangzi', password: 'bad' }, servers.mongoServer({ password: 's3cret', badPassword: true }))
    ).toThrow(/Authentication failed/);
  });
});
