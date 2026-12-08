'use strict';

const { test, expect, describe } = require('bun:test');

const { createMockHost, loadPlugin } = require('@bangzi-dev/devkit/mock-host');
const servers = require('@bangzi-dev/devkit/fake-servers');

function checkWith(target, config, route, timeoutMs) {
  const host = createMockHost({ net: { routes: { [target]: route } } });
  const { plugin } = loadPlugin(__dirname, host);
  return { result: plugin.check({ target: target, config: config, timeoutMs: timeoutMs || 5000 }), host: host };
}

describe('check-redis', () => {
  test('PING with the ACL auth form', () => {
    const { result } = checkWith(
      '127.0.0.1:6379',
      { username: 'bangzi', password: 's3cret', database: 3 },
      servers.redisServer({})
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('PONG');
  });

  test('assert mode compares the rendered reply', () => {
    const { result } = checkWith(
      '127.0.0.1:6379',
      { password: 's3cret', mode: 'assert', command: 'GET health:status', expectReply: 'healthy' },
      servers.redisServer({})
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('assertion passed');
  });

  test('a mismatching reply fails the check', () => {
    const { result } = checkWith(
      '127.0.0.1:6379',
      { mode: 'assert', command: 'GET health:status', expectReply: 'degraded' },
      servers.redisServer({})
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain('assertion failed');
  });

  test('a wrong password fails the check', () => {
    expect(() =>
      checkWith('127.0.0.1:6379', { password: 'bad' }, servers.redisServer({ badPassword: true }))
    ).toThrow(/WRONGPASS/);
  });
});
