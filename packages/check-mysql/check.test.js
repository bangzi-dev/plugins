'use strict';

const { test, expect, describe } = require('bun:test');
const nodeCrypto = require('node:crypto');

const { createMockHost, loadPlugin } = require('@bangzi-dev/devkit/mock-host');
const servers = require('@bangzi-dev/devkit/fake-servers');

// The entry here is the generated index.js, so a fresh checkout has to run
// `bun run build check-mysql` before this file can load anything.
function checkWith(target, config, route, timeoutMs) {
  const host = createMockHost({ net: { routes: { [target]: route } } });
  const { plugin } = loadPlugin(__dirname, host);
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
    const { result } = checkWith(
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
    const route = servers.mysqlServer({ salt: Array.from(salt), columns: ['jobs'], rows: [['0']] });

    const passing = checkWith(
      '127.0.0.1:3306',
      { username: 'bangzi', password: 'p', mode: 'assert', query: 'SELECT COUNT(*) AS jobs FROM queue', expectColumn: 'jobs', expectOperator: 'eq', expectValue: '0' },
      route
    );
    expect(passing.result.ok).toBe(true);
    expect(passing.result.message).toContain('assertion passed');

    const broken = checkWith(
      '127.0.0.1:3306',
      { username: 'bangzi', password: 'p', mode: 'assert', query: 'SELECT COUNT(*) AS jobs FROM queue', expectColumn: 'jobs', expectOperator: 'gt', expectValue: '5' },
      servers.mysqlServer({ salt: Array.from(salt), columns: ['jobs'], rows: [['0']] })
    );
    expect(broken.result.ok).toBe(false);
    expect(broken.result.message).toContain('assertion failed');
  });

  test('caching_sha2_password fast path succeeds', () => {
    const record = [];
    const { result } = checkWith(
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

  test('caching_sha2_password full auth requests the server key instead of passing quietly', () => {
    // The fake server sends "perform full authentication" and stops, so the
    // plugin must be seen asking for the RSA key and then failing on the silent
    // peer. It used to return ok:true with a "degraded" note here, which turned
    // an unusable account into a green check.
    expect(() =>
      checkWith('127.0.0.1:3306', { username: 'bangzi', password: 's3cret' }, servers.mysqlServer({ salt: Array.from(salt), plugin: 'caching_sha2_password', fullAuth: true }))
    ).toThrow(/requesting the RSA public key/);
  });

  test('access denied fails the check', () => {
    expect(() =>
      checkWith('127.0.0.1:3306', { username: 'bangzi', password: 'bad' }, servers.mysqlServer({ salt: Array.from(salt), denyAuth: true }))
    ).toThrow(/Access denied/);
  });

  test('a missing username is rejected before dialling', () => {
    const host = createMockHost({ net: { routes: {} } });
    const { plugin } = loadPlugin(__dirname, host);
    expect(() => plugin.check({ target: '127.0.0.1:3306', config: {} })).toThrow(/username is required/);
    expect(host.mock.connections.length).toBe(0);
  });
});
