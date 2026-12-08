'use strict';

const { test, expect, describe } = require('bun:test');

const { createMockHost, loadPlugin } = require('@bangzi-dev/devkit/mock-host');
const servers = require('@bangzi-dev/devkit/fake-servers');

// The entry here is the generated index.js, so a fresh checkout has to run
// `bun run build check-postgres` before this file can load anything.
function checkWith(target, config, route, timeoutMs) {
  const host = createMockHost({ net: { routes: { [target]: route } } });
  const { plugin } = loadPlugin(__dirname, host);
  return { result: plugin.check({ target: target, config: config, timeoutMs: timeoutMs || 5000 }), host: host };
}

describe('check-postgres', () => {
  test('trust authentication and SELECT 1', () => {
    const { result } = checkWith('127.0.0.1:5432', { username: 'bangzi' }, servers.pgServer({ auth: 'trust' }));
    expect(result.ok).toBe(true);
    expect(result.message).toContain('SELECT 1');
  });

  test('md5 authentication sends the expected digest', () => {
    const { result } = checkWith(
      '127.0.0.1:5432',
      { username: 'bangzi', password: 's3cret' },
      servers.pgServer({ auth: 'md5', password: 's3cret', user: 'bangzi' })
    );
    expect(result.ok).toBe(true);
  });

  test('cleartext authentication', () => {
    const { result } = checkWith(
      '127.0.0.1:5432',
      { username: 'bangzi', password: 's3cret' },
      servers.pgServer({ auth: 'cleartext' })
    );
    expect(result.ok).toBe(true);
  });

  test('SCRAM-SHA-256 completes the exchange and verifies the server signature', () => {
    const { result } = checkWith(
      '127.0.0.1:5432',
      { username: 'bangzi', password: 's3cret' },
      servers.pgServer({ auth: 'scram', password: 's3cret' })
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('SELECT 1');
  });

  test('a server that reports many settings still finishes authentication', () => {
    const { result } = checkWith(
      '127.0.0.1:5432',
      { username: 'bangzi' },
      servers.pgServer({ auth: 'trust', paramStatusCount: 40 })
    );
    expect(result.ok).toBe(true);
  });

  test('assert mode reads a DataRow', () => {
    const { result } = checkWith(
      '127.0.0.1:5432',
      {
        username: 'bangzi',
        mode: 'assert',
        query: 'SELECT count(*) AS queued FROM jobs',
        expectColumn: 'queued',
        expectOperator: 'gte',
        expectValue: '1',
      },
      servers.pgServer({ auth: 'trust', columns: ['queued'], rows: [['7']] })
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('assertion passed');
  });

  test('a wrong password fails the check', () => {
    expect(() =>
      checkWith('127.0.0.1:5432', { username: 'bangzi', password: 'bad' }, servers.pgServer({ auth: 'md5', password: 's3cret', badPassword: true }))
    ).toThrow(/password authentication failed/);
  });
});
