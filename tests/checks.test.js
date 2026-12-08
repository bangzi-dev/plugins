'use strict';

const { test, expect, describe } = require('bun:test');
const nodeCrypto = require('node:crypto');
const path = require('node:path');

const { createMockHost, loadPlugin } = require('@bangzi-dev/devkit/mock-host');
const servers = require('./helpers/servers');

const PACKAGES = path.join(__dirname, '..', 'packages');

function runCheck(id, target, config, route, timeoutMs) {
  const host = createMockHost({ net: { routes: { [target]: route } } });
  const { plugin } = loadPlugin(path.join(PACKAGES, id), host);
  return { result: plugin.check({ target: target, config: config, timeoutMs: timeoutMs || 5000 }), host: host };
}

function sha1(value) {
  return nodeCrypto.createHash('sha1').update(value).digest();
}

function sha256(value) {
  return nodeCrypto.createHash('sha256').update(value).digest();
}

function xor(a, b) {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i];
  return out;
}

// Reads username and auth response out of a HandshakeResponse41 payload.
function parseHandshakeResponse(payload) {
  let offset = 4 + 4 + 1 + 23;
  let nameEnd = offset;
  while (payload[nameEnd] !== 0) nameEnd++;
  const username = payload.toString('utf8', offset, nameEnd);
  offset = nameEnd + 1;
  const length = payload[offset];
  offset += 1;
  return { username: username, authResponse: payload.subarray(offset, offset + length) };
}

describe('check-mysql', () => {
  const salt = Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4', 'hex');

  test('liveness authenticates with mysql_native_password and runs SELECT 1', () => {
    const record = [];
    const { result } = runCheck(
      'check-mysql',
      '127.0.0.1:3306',
      { username: 'bangzi', password: 's3cret', database: 'app' },
      servers.mysqlServer({ salt: Array.from(salt), record: record })
    );

    expect(result.ok).toBe(true);
    expect(result.message).toContain('SELECT 1');
    expect(typeof result.latencyMs).toBe('number');

    const parsed = parseHandshakeResponse(record[0]);
    expect(parsed.username).toBe('bangzi');
    const stage1 = sha1(Buffer.from('s3cret', 'utf8'));
    const stage2 = sha1(stage1);
    const expected = xor(stage1, sha1(Buffer.concat([salt, stage2])));
    expect(parsed.authResponse.equals(expected)).toBe(true);
  });

  test('assert mode compares the first row against the expectation', () => {
    const route = servers.mysqlServer({
      salt: Array.from(salt),
      columns: ['jobs'],
      rows: [['0']],
    });

    const failing = runCheck(
      'check-mysql',
      '127.0.0.1:3306',
      { username: 'bangzi', password: 'p', mode: 'assert', query: 'SELECT COUNT(*) AS jobs FROM queue', expectColumn: 'jobs', expectOperator: 'eq', expectValue: '0' },
      route
    );
    expect(failing.result.ok).toBe(true);
    expect(failing.result.message).toContain('assertion passed');

    const broken = runCheck(
      'check-mysql',
      '127.0.0.1:3306',
      { username: 'bangzi', password: 'p', mode: 'assert', query: 'SELECT COUNT(*) AS jobs FROM queue', expectColumn: 'jobs', expectOperator: 'gt', expectValue: '5' },
      servers.mysqlServer({ salt: Array.from(salt), columns: ['jobs'], rows: [['0']] })
    );
    expect(broken.result.ok).toBe(false);
    expect(broken.result.message).toContain('assertion failed');
  });

  test('caching_sha2_password fast path succeeds', () => {
    const record = [];
    const { result } = runCheck(
      'check-mysql',
      '127.0.0.1:3306',
      { username: 'bangzi', password: 's3cret' },
      servers.mysqlServer({ salt: Array.from(salt), plugin: 'caching_sha2_password', record: record })
    );

    expect(result.ok).toBe(true);
    expect(result.message).toContain('SELECT 1');

    const parsed = parseHandshakeResponse(record[0]);
    const first = sha256(Buffer.from('s3cret', 'utf8'));
    const second = sha256(first);
    const expected = xor(first, sha256(Buffer.concat([second, salt])));
    expect(parsed.authResponse.equals(expected)).toBe(true);
  });

  test('caching_sha2_password full auth degrades to a handshake probe', () => {
    const { result } = runCheck(
      'check-mysql',
      '127.0.0.1:3306',
      { username: 'bangzi', password: 's3cret' },
      servers.mysqlServer({ salt: Array.from(salt), plugin: 'caching_sha2_password', fullAuth: true })
    );

    expect(result.ok).toBe(true);
    expect(result.message).toContain('degraded');
    expect(result.message).toContain('caching_sha2_password');
  });

  test('access denied fails the check', () => {
    expect(() =>
      runCheck('check-mysql', '127.0.0.1:3306', { username: 'bangzi', password: 'bad' }, servers.mysqlServer({ salt: Array.from(salt), denyAuth: true }))
    ).toThrow(/Access denied/);
  });

  test('a missing username is rejected before dialling', () => {
    const host = createMockHost({ net: { routes: {} } });
    const { plugin } = loadPlugin(path.join(PACKAGES, 'check-mysql'), host);
    expect(() => plugin.check({ target: '127.0.0.1:3306', config: {} })).toThrow(/username is required/);
    expect(host.mock.connections.length).toBe(0);
  });
});

describe('check-postgres', () => {
  test('trust authentication and SELECT 1', () => {
    const { result } = runCheck('check-postgres', '127.0.0.1:5432', { username: 'bangzi' }, servers.pgServer({ auth: 'trust' }));
    expect(result.ok).toBe(true);
    expect(result.message).toContain('SELECT 1');
  });

  test('md5 authentication sends the expected digest', () => {
    const { result } = runCheck(
      'check-postgres',
      '127.0.0.1:5432',
      { username: 'bangzi', password: 's3cret' },
      servers.pgServer({ auth: 'md5', password: 's3cret', user: 'bangzi' })
    );
    expect(result.ok).toBe(true);
  });

  test('cleartext authentication', () => {
    const { result } = runCheck(
      'check-postgres',
      '127.0.0.1:5432',
      { username: 'bangzi', password: 's3cret' },
      servers.pgServer({ auth: 'cleartext' })
    );
    expect(result.ok).toBe(true);
  });

  test('SCRAM-SHA-256 completes the exchange and verifies the server signature', () => {
    const { result } = runCheck(
      'check-postgres',
      '127.0.0.1:5432',
      { username: 'bangzi', password: 's3cret' },
      servers.pgServer({ auth: 'scram', password: 's3cret' })
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('SELECT 1');
  });

  test('assert mode reads a DataRow', () => {
    const { result } = runCheck(
      'check-postgres',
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
      runCheck('check-postgres', '127.0.0.1:5432', { username: 'bangzi', password: 'bad' }, servers.pgServer({ auth: 'md5', password: 's3cret', badPassword: true }))
    ).toThrow(/password authentication failed/);
  });
});

describe('check-redis', () => {
  test('PING with the ACL auth form', () => {
    const { result } = runCheck(
      'check-redis',
      '127.0.0.1:6379',
      { username: 'bangzi', password: 's3cret', database: 3 },
      servers.redisServer({})
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('PONG');
  });

  test('assert mode compares the rendered reply', () => {
    const { result } = runCheck(
      'check-redis',
      '127.0.0.1:6379',
      { password: 's3cret', mode: 'assert', command: 'GET health:status', expectReply: 'healthy' },
      servers.redisServer({})
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('assertion passed');
  });

  test('a mismatching reply fails the check', () => {
    const { result } = runCheck(
      'check-redis',
      '127.0.0.1:6379',
      { mode: 'assert', command: 'GET health:status', expectReply: 'degraded' },
      servers.redisServer({})
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain('assertion failed');
  });

  test('a wrong password fails the check', () => {
    expect(() =>
      runCheck('check-redis', '127.0.0.1:6379', { password: 'bad' }, servers.redisServer({ badPassword: true }))
    ).toThrow(/WRONGPASS/);
  });
});

describe('check-mongodb', () => {
  test('hello + ping without authentication', () => {
    const { result } = runCheck('check-mongodb', '127.0.0.1:27017', {}, servers.mongoServer({}));
    expect(result.ok).toBe(true);
    expect(result.message).toContain('hello + ping ok');
    expect(result.message).toContain('maxWireVersion 21');
  });

  test('SCRAM-SHA-256 authentication before ping', () => {
    const { result } = runCheck(
      'check-mongodb',
      '127.0.0.1:27017',
      { username: 'bangzi', password: 's3cret', authSource: 'admin' },
      servers.mongoServer({ password: 's3cret' })
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain('authenticated as bangzi');
  });

  test('a wrong password fails the check', () => {
    expect(() =>
      runCheck('check-mongodb', '127.0.0.1:27017', { username: 'bangzi', password: 'bad' }, servers.mongoServer({ password: 's3cret', badPassword: true }))
    ).toThrow(/Authentication failed/);
  });
});
