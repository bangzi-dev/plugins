'use strict';

const { test, expect, describe } = require('bun:test');
const nodeCrypto = require('node:crypto');
const path = require('node:path');

const { createMockHost } = require('@bangzi-dev/devkit/mock-host');
const { bundle } = require('../scripts/build.js');

const RUNTIME_FILE = path.join(__dirname, '..', 'runtime', 'index.ts');

// The runtime reaches for the injected `host` global, so it has to be evaluated
// the way the sandbox evaluates it rather than required: bundle it the same way
// `bun run build` bundles a plugin entry (scripts/build.js `bundle()`), then run
// the bundle text through the host's `module`/`exports`/`host` wrapper. Bundling
// rather than transpiling the lone file is what a named-export runtime needs —
// the entry form is what turns those exports into the CommonJS object the tests
// read properties off.
async function loadRuntime(host) {
  const source = await bundle(RUNTIME_FILE);
  const scope = { exports: {} };
  new Function('module', 'exports', 'host', source)(scope, scope.exports, host);
  return scope.exports;
}

const rt = await loadRuntime(createMockHost());

function hex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function xor(a, b) {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i];
  return out;
}

function fakeConn(chunks) {
  const reads = [];
  return {
    reads: reads,
    read(n) {
      reads.push(n);
      const next = chunks.shift();
      return next === undefined ? null : next;
    },
    write() {},
    close() {},
  };
}

function b64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

describe('byte helpers', () => {
  test('utf8 round-trips astral characters', () => {
    const text = 'bangkzi ✓ 日本語 🎲';
    const bytes = rt.utf8Encode(text);
    expect(rt.utf8Decode(bytes)).toBe(text);
    expect(Buffer.from(bytes).toString('utf8')).toBe(text);
  });

  test('byteString is one code unit per byte', () => {
    expect(rt.byteString([0x41, 0xff])).toBe('Aÿ');
  });

  test('hex and base64 agree with node', () => {
    const bytes = [0, 15, 16, 255, 128];
    expect(rt.hexEncode(bytes)).toBe(Buffer.from(bytes).toString('hex'));
    expect(rt.hexDecode('000f10ff80')).toEqual(bytes);
    expect(rt.base64Encode(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(rt.base64Decode(rt.base64Encode(bytes))).toEqual(bytes);
  });

  test('xor pads the shorter side', () => {
    expect(rt.xorBytes([1, 2, 3, 4], [0xff, 0x0f])).toEqual([0xfe, 0x0d, 3, 4]);
  });
});

describe('integer helpers', () => {
  const bytes = [0x12, 0x34, 0x56, 0x78];

  test('endianness is explicit', () => {
    expect(rt.readInt32BE(bytes, 0)).toBe(0x12345678);
    expect(rt.readInt32LE(bytes, 0)).toBe(0x78563412);
  });

  test('signed reads wrap past 0x7fffffff', () => {
    expect(rt.readInt32BE([0xff, 0xff, 0xff, 0xff], 0)).toBe(-1);
    expect(rt.readUint32BE([0xff, 0xff, 0xff, 0xff], 0)).toBe(4294967295);
    expect(rt.readInt32LE([0xff, 0xff, 0xff, 0xff], 0)).toBe(-1);
    expect(rt.readUint32LE([0xff, 0xff, 0xff, 0xff], 0)).toBe(4294967295);
  });

  test('push helpers match int32LE', () => {
    const be = [];
    const le = [];
    rt.pushUint32BE(be, 0xdeadbeef);
    rt.pushUint32LE(le, 0xdeadbeef);
    expect(be).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(le).toEqual(rt.int32LE(0xdeadbeef).slice());
    expect(rt.readUint32LE(le, 0)).toBe(0xdeadbeef);
  });

  test('64 bit and double reads match a DataView', () => {
    const buf = Buffer.alloc(8);
    buf.writeDoubleLE(-12.5, 0);
    expect(rt.readDoubleLE([...buf], 0)).toBe(-12.5);
    buf.writeBigInt64LE(-2n);
    expect(rt.readInt64LE([...buf], 0)).toBe(-2);
  });

  test('pushCString appends the terminator', () => {
    const out = [9];
    rt.pushCString(out, 'ab');
    expect(out).toEqual([9, 0x61, 0x62, 0]);
  });
});

describe('digest adapters', () => {
  test('they match node for byte-string input', () => {
    expect(rt.sha256Bytes('abc')).toEqual([...nodeCrypto.createHash('sha256').update('abc').digest()]);
    expect(rt.sha1Bytes('abc')).toEqual([...nodeCrypto.createHash('sha1').update('abc').digest()]);
    expect(rt.md5Hex('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(rt.hmacBytes([1, 2], [3, 4])).toEqual([
      ...nodeCrypto.createHmac('sha256', Buffer.from([1, 2])).update(Buffer.from([3, 4])).digest(),
    ]);
  });
});

describe('createReader', () => {
  test('reassembles a message split across reads', () => {
    const conn = fakeConn([b64([1, 2]), b64([3, 4, 5])]);
    const reader = rt.createReader(conn, { maxBufferBytes: 16 });
    expect(reader.readExact(4)).toEqual([1, 2, 3, 4]);
    expect(reader.readExact(1)).toEqual([5]);
    expect(reader.readExact(0)).toEqual([]);
  });

  test('returns null once the peer is done', () => {
    const conn = fakeConn([b64([1, 2])]);
    expect(rt.createReader(conn).readExact(3)).toBe(null);
  });

  test('refuses a read window larger than the cap', () => {
    const conn = fakeConn([]);
    expect(() => rt.createReader(conn, { maxBufferBytes: 64 }).readExact(65)).toThrow(/exceeds the 64 byte plugin limit/);
  });

  test('refuses a peer that over-delivers past the cap', () => {
    // The host hands back at most what was asked for; a plugin that gets more has
    // lost track of the framing, so the surplus is an error rather than a buffer.
    const conn = fakeConn([b64(new Array(300).fill(7))]);
    expect(() => rt.createReader(conn, { maxBufferBytes: 128 }).readExact(100)).toThrow(/for a 100 byte read/);
  });

  test('defaults to one mebibyte', () => {
    const conn = fakeConn([]);
    expect(() => rt.createReader(conn).readExact(rt.MAX_MESSAGE_BYTES + 1)).toThrow(/1048576/);
  });
});

describe('createCursor', () => {
  test('walks a packet in both endiannesses', () => {
    // 0x0102 as LE is 0x0201, and as BE it is 0x0102: the name has to pick.
    const cur = rt.createCursor([0x01, 0x02, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xff]);
    expect(cur.uint16LE()).toBe(0x0201);
    expect(cur.uint16BE()).toBe(0xfeff);
    expect(cur.int32BE()).toBe(-1);
    expect(cur.atEnd()).toBe(true);
    expect(cur.remaining()).toBe(0);
  });

  test('reads strings with and without a length', () => {
    const cur = rt.createCursor(rt.utf8Encode('app\0public\0'));
    expect(cur.cstr()).toBe('app');
    expect(cur.cstr()).toBe('public');
    expect(cur.cstr()).toBe('');
  });

  test('a cstr that runs to the end of the packet does not overrun', () => {
    const cur = rt.createCursor(rt.utf8Encode('no terminator'));
    expect(cur.cstr()).toBe('no terminator');
    expect(cur.atEnd()).toBe(true);
  });

  test('skip, byte and text advance together', () => {
    const cur = rt.createCursor(rt.utf8Encode('9ok-').concat([0x00, 0x20]));
    expect(cur.byte()).toBe(0x39);
    cur.skip(2);
    expect(cur.text(1)).toBe('-');
    expect(cur.bytes(2)).toEqual([0x00, 0x20]);
    expect(cur.remaining()).toBe(0);
  });
});

describe('trimTrailingNul', () => {
  test('drops the padding without touching the buffer passed in', () => {
    const bytes = [104, 101, 108, 108, 111, 0, 0];
    expect(rt.trimTrailingNul(bytes)).toEqual([104, 101, 108, 108, 111]);
    expect(bytes.length).toBe(7);
  });
});

describe('capability guards', () => {
  test('requireHostApi passes what the host has and names what it lacks', () => {
    expect(() => rt.requireHostApi(true, 'x', 'y')).not.toThrow();
    expect(() => rt.requireHostApi(false, 'host.crypto.rsaEncrypt', 'upgrade to bangzi 1.2')).toThrow(
      /does not provide host\.crypto\.rsaEncrypt — upgrade to bangzi 1\.2/
    );
  });

  test('startTls returns what the handshake negotiated', () => {
    const conn = { startTls: (opts) => ({ version: 'TLS 1.3', cipher: 'X', verified: !opts.skipVerify }) };
    expect(rt.startTls(conn, { skipVerify: true }, 'tlsMode')).toEqual({ version: 'TLS 1.3', cipher: 'X', verified: false });
  });

  test('startTls fails with the field the operator can turn off', () => {
    expect(() => rt.startTls({}, {}, 'sslMode')).toThrow(/does not provide a TLS upgrade on an open connection.*set sslMode to "off"/);
  });

  test('a silent upgrade is a failure, not a plaintext pass', () => {
    expect(() => rt.startTls({ startTls: () => null }, {}, 'tlsMode')).toThrow(/reported no negotiated version/);
  });
});

describe('parseTarget', () => {
  test('host, host:port and URL forms', () => {
    expect(rt.parseTarget('db.example', 5432)).toEqual({ host: 'db.example', port: 5432 });
    expect(rt.parseTarget('db.example:6432', 5432)).toEqual({ host: 'db.example', port: 6432 });
    expect(rt.parseTarget('postgres://user:pw@db.example:6432/app', 5432)).toEqual({ host: 'db.example', port: 6432 });
    expect(rt.parseTarget('[::1]:5432', 5432)).toEqual({ host: '::1', port: 5432 });
  });

  test('refuses an empty host and an out-of-range port', () => {
    expect(() => rt.parseTarget(':5432', 5432)).toThrow(/host is empty/);
    expect(() => rt.parseTarget('db.example:0', 5432)).toThrow(/invalid target port/);
  });
});

describe('clampTimeoutMs', () => {
  test('falls back, then caps', () => {
    expect(rt.clampTimeoutMs({})).toBe(10000);
    expect(rt.clampTimeoutMs({ timeoutMs: 250 })).toBe(250);
    expect(rt.clampTimeoutMs({ timeoutMs: 120000 })).toBe(30000);
  });
});

describe('scram', () => {
  const password = 'pencil';
  const nonce = 'r0GrP4d9OvaZAz5LHm0YUg';
  const clientFirstBare = 'n=,r=' + nonce;
  const salt = 'WXrxYXp6a2xNeXBRV1FYSw';
  const serverFirst = 'r=' + nonce + 'server,s=' + salt + ',i=4096';

  test('pbkdf2Sha256 matches node', () => {
    const expected = nodeCrypto.pbkdf2Sync('pass', 'salt', 4096, 32, 'sha256');
    expect(rt.hexEncode(rt.pbkdf2Sha256(rt.utf8Encode('pass'), rt.utf8Encode('salt'), 4096))).toBe(expected.toString('hex'));
  });

  test('client proof and server signature match an independent computation', () => {
    const saltBytes = Buffer.from(salt, 'base64');
    const salted = nodeCrypto.pbkdf2Sync(password, saltBytes, 4096, 32, 'sha256');
    const clientKey = nodeCrypto.createHmac('sha256', salted).update('Client Key').digest();
    const storedKey = nodeCrypto.createHash('sha256').update(clientKey).digest();
    const withoutProof = 'c=biws,r=' + nonce + 'server';
    const authMessage = clientFirstBare + ',' + serverFirst + ',' + withoutProof;
    const signature = nodeCrypto.createHmac('sha256', storedKey).update(authMessage).digest();
    const serverKey = nodeCrypto.createHmac('sha256', salted).update('Server Key').digest();
    const serverSignature = nodeCrypto.createHmac('sha256', serverKey).update(authMessage).digest();

    const final = rt.scramFinal({ clientNonce: nonce, clientFirstBare: clientFirstBare }, serverFirst, password);
    expect(final.withoutProof).toBe(withoutProof);
    expect(hex(final.clientProof)).toBe(xor(clientKey, signature).toString('hex'));
    expect(hex(final.serverSignature)).toBe(serverSignature.toString('hex'));
    // What a client sends is the proof, base64 encoded.
    expect(rt.base64Encode(final.clientProof)).toBe(xor(clientKey, signature).toString('base64'));
  });

  test('rejects a server that did not extend the client nonce', () => {
    const bad = 'r=somethingelse,s=' + salt + ',i=4096';
    expect(() => rt.scramFinal({ clientNonce: nonce, clientFirstBare: clientFirstBare }, bad, password)).toThrow(/nonce mismatch/);
  });

  test('rejects an absurd iteration count', () => {
    const bad = 'r=' + nonce + 'server,s=' + salt + ',i=99999999';
    expect(() => rt.scramFinal({ clientNonce: nonce, clientFirstBare: clientFirstBare }, bad, password)).toThrow(
      /unsupported SCRAM iteration count/,
    );
  });

  test('escapes the SASL name separators', () => {
    expect(rt.escapeSaslName('a=b,c')).toBe('a=3Db=2Cc');
  });

  test('nonces are base64, unpadded and distinct', () => {
    const seen = new Set();
    for (let i = 0; i < 20; i++) {
      const nonce2 = rt.scramNonce();
      expect(nonce2).toMatch(/^[A-Za-z0-9+/]{24}$/);
      seen.add(nonce2);
    }
    expect(seen.size).toBe(20);
  });
});

describe('assertions', () => {
  test('text operators', () => {
    expect(rt.compare('abc', 'eq', 'abc')).toBe(true);
    expect(rt.compare('abc', 'ne', 'abd')).toBe(true);
    expect(rt.compare('abc', 'contains', 'b')).toBe(true);
    expect(rt.compare(null, 'empty', '')).toBe(true);
    expect(rt.compare('x', 'notEmpty', '')).toBe(true);
  });

  test('numeric operators coerce', () => {
    expect(rt.compare('5', 'gt', '4')).toBe(true);
    expect(rt.compare('5', 'gte', '5')).toBe(true);
    expect(rt.compare('4', 'lt', '5')).toBe(true);
    expect(rt.compare('5', 'lte', '5')).toBe(true);
    expect(() => rt.compare('abc', 'gt', '4')).toThrow(/needs numeric values/);
    expect(() => rt.compare('5', 'between', '4')).toThrow(/unknown comparison operator/);
  });

  test('evaluates the first row by index or name', () => {
    const result = { columns: ['n', 'name'], rows: [['3', 'three']] };
    expect(rt.evaluateAssertion({ expectColumn: '1', expectValue: 'three' }, result).ok).toBe(true);
    expect(rt.evaluateAssertion({ expectColumn: 'name', expectValue: 'three' }, result).ok).toBe(true);
    expect(rt.evaluateAssertion({ expectColumn: 'n', expectOperator: 'lt', expectValue: '4' }, result).ok).toBe(true);
    expect(rt.evaluateAssertion({ expectColumn: 'missing' }, result).ok).toBe(false);
    expect(rt.evaluateAssertion({}, { columns: [], rows: [] }).detail).toBe('query returned no rows');
  });
});
