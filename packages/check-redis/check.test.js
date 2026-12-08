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

  // A double that never registers onTls does not speak TLS, so the upgrade fails
  // rather than "succeeding" against a peer that never agreed.
  function tlsRoute(route, upgrades, order) {
    return (ctl) => {
      ctl.onTls((options) => {
        upgrades.push(options);
        order.push('tls');
        return { version: 'TLS 1.3', cipher: 'TLS_AES_128_GCM_SHA256', verified: !options.skipVerify };
      });
      ctl.onWrite(() => order.push('write'));
      route(ctl);
    };
  }

  test('tlsMode upgrades the socket before the first RESP byte', () => {
    const upgrades = [];
    const order = [];
    const { result, host } = checkWith(
      '127.0.0.1:6379',
      { password: 's3cret', tlsMode: 'required' },
      tlsRoute(servers.redisServer({}), upgrades, order)
    );
    expect(order[0]).toBe('tls');
    expect(upgrades.length).toBe(1);
    expect(upgrades[0].skipVerify).toBe(true);
    expect(host.mock.tlsUpgrades[0]).toMatchObject({ host: '127.0.0.1', port: 6379 });
    expect(result.ok).toBe(true);
    expect(result.message).toContain('over TLS 1.3 (certificate not verified)');
  });

  test('verify-full sends the anchor and the name it checks', () => {
    const upgrades = [];
    const { result } = checkWith(
      '127.0.0.1:6379',
      {
        password: 's3cret',
        tlsMode: 'verify-full',
        tlsRootCert: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
        tlsServerName: 'cache.example.com',
      },
      tlsRoute(servers.redisServer({}), upgrades, [])
    );
    expect(upgrades[0].skipVerify).toBeFalsy();
    expect(upgrades[0].serverName).toBe('cache.example.com');
    expect(upgrades[0].rootPem).toContain('BEGIN CERTIFICATE');
    expect(result.message).toContain('over TLS 1.3');
    expect(result.message).not.toContain('not verified');
  });

  test('a peer that does not speak TLS fails the check', () => {
    expect(() =>
      checkWith('127.0.0.1:6379', { password: 's3cret', tlsMode: 'required' }, servers.redisServer({}))
    ).toThrow(/does not accept a TLS upgrade/);
  });

  test('a refused dial reports the reason instead of the worker stack', () => {
    // goja hands a failed host call back as a GoError: the message is Go's own text and
    // the stack belongs to the host, which is what rt.connect exists to keep out.
    const refused = function () {
      const cause = new Error('host: connect 127.0.0.1:6399: dial tcp 127.0.0.1:6399: connect: connection refused');
      cause.name = 'GoError';
      cause.stack = cause.message + '\n\tat github.com/dop251/goja/worker.(*worker).bind.func1 (native)';
      throw cause;
    };
    const host = createMockHost({ net: { routes: { '127.0.0.1:6399': refused } } });
    const { plugin } = loadPlugin(__dirname, host);
    let shown = '';
    try {
      plugin.check({ target: '127.0.0.1:6399', config: {}, timeoutMs: 5000 });
    } catch (err) {
      shown = String(err.message);
    }
    expect(shown).toContain('connection refused');
    expect(shown).not.toContain('host: connect');
    expect(shown).not.toContain('github.com');
  });
});
