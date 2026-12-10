'use strict';

const { test, expect, describe } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nodeCrypto = require('node:crypto');

const { createMockHost, hostAllowed } = require('@bangzi-dev/devkit/mock-host');
const { validateDir, satisfies, coversEntry } = require('@bangzi-dev/devkit/validate');

const PACKAGES = path.join(__dirname, '..', 'packages');

function writePlugin(dir, overrides) {
  const files = Object.assign(
    {
      'package.json': {
        name: '@bangzi-dev/plugin-notifier-demo',
        version: '1.0.0',
        files: ['package.json', 'manifest.json', 'index.js', 'README.md'],
      },
      'manifest.json': {
        id: 'notifier-demo',
        name: 'Demo',
        version: '1.0.0',
        hostApiVersion: '^1.0.0',
        kind: 'notifier',
        description: 'demo plugin',
        entry: 'index.js',
        permissions: { network: ['api.example.com'] },
        configSchema: { type: 'object', properties: { token: { type: 'string' } } },
      },
      'index.js':
        "module.exports = { notify: function (e, c) { host.http.post('https://api.example.com/hook', { body: '{}' }); return { ok: true }; }, test: function (c) { return { ok: true }; } };",
      'README.md': '# Demo\n',
    },
    overrides
  );

  fs.mkdirSync(dir, { recursive: true });
  for (const name of Object.keys(files)) {
    const content = typeof files[name] === 'string' ? files[name] : JSON.stringify(files[name], null, 2);
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bangzi-plugin-'));
}

describe('devkit validate', () => {
  test('every package in this repository validates', () => {
    const dirs = fs.readdirSync(PACKAGES).map((name) => path.join(PACKAGES, name));
    for (const dir of dirs) {
      const report = validateDir(dir);
      expect(report.errors).toEqual([]);
    }
  });

  test('a minimal plugin passes', () => {
    const report = validateDir(writePlugin(tempDir(), {}));
    expect(report.errors).toEqual([]);
  });

  test('an id without its kind prefix is rejected', () => {
    const manifest = {
      id: 'demo',
      name: 'Demo',
      version: '1.0.0',
      hostApiVersion: '^1.0.0',
      kind: 'notifier',
      description: 'demo plugin',
      entry: 'index.js',
      permissions: { network: ['api.example.com'] },
      configSchema: { type: 'object', properties: { token: { type: 'string' } } },
    };
    const bare = validateDir(
      writePlugin(tempDir(), {
        'package.json': {
          name: '@bangzi-dev/plugin-demo',
          version: '1.0.0',
          files: ['package.json', 'manifest.json', 'index.js', 'README.md'],
        },
        'manifest.json': manifest,
      })
    );
    expect(bare.errors.join(' ')).toMatch(/manifest\.id "demo" must start with "notifier-" for kind "notifier"/);

    const wrongKind = validateDir(
      writePlugin(tempDir(), {
        'manifest.json': Object.assign({}, manifest, { id: 'notifier-redis', kind: 'check' }),
      })
    );
    expect(wrongKind.errors.join(' ')).toMatch(/manifest\.id "notifier-redis" must start with "check-" for kind "check"/);
  });

  test('an official-scope name must be exactly plugin-<id>, a community scope is free', () => {
    const files = ['package.json', 'manifest.json', 'index.js', 'README.md'];
    const official = validateDir(
      writePlugin(tempDir(), {
        'package.json': { name: '@bangzi-dev/notifier-demo', version: '1.0.0', files },
      })
    );
    expect(official.errors.join(' ')).toMatch(/package\.json name "@bangzi-dev\/notifier-demo" must be @bangzi-dev\/plugin-notifier-demo/);

    const community = validateDir(
      writePlugin(tempDir(), {
        'package.json': { name: 'your-scope/bangzi-plugin-mine', version: '1.0.0', files },
        'manifest.json': {
          id: 'notifier-mine',
          name: 'Mine',
          version: '1.0.0',
          hostApiVersion: '^1.0.0',
          kind: 'notifier',
          description: 'community demo plugin',
          entry: 'index.js',
          permissions: { network: ['api.example.com'] },
          configSchema: { type: 'object', properties: { token: { type: 'string' } } },
        },
      })
    );
    expect(community.errors).toEqual([]);
  });

  test('runtime dependencies are rejected', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'package.json': {
          name: '@bangzi-dev/plugin-notifier-demo',
          version: '1.0.0',
          dependencies: { axios: '^1.0.0' },
          files: ['package.json', 'manifest.json', 'index.js', 'README.md'],
        },
      })
    );
    expect(report.errors.join(' ')).toMatch(/dependencies must be empty/);
  });

  test('an extra file in the files whitelist is rejected', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'package.json': {
          name: '@bangzi-dev/plugin-notifier-demo',
          version: '1.0.0',
          files: ['package.json', 'manifest.json', 'index.js', 'README.md', 'lib.js'],
        },
      })
    );
    expect(report.errors.join(' ')).toMatch(/is not one of/);
  });

  test('a root logo is an allowed icon file', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'package.json': {
          name: '@bangzi-dev/plugin-notifier-demo',
          version: '1.0.0',
          files: ['package.json', 'manifest.json', 'index.js', 'README.md', 'logo.svg'],
        },
        'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"></svg>',
      })
    );
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  test('a mark in a wide box is warned about, not rejected', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'package.json': {
          name: '@bangzi-dev/plugin-notifier-demo',
          version: '1.0.0',
          files: ['package.json', 'manifest.json', 'index.js', 'README.md', 'logo.svg'],
        },
        'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 40"></svg>',
      })
    );
    expect(report.errors).toEqual([]);
    expect(report.warnings.join(' ')).toContain('square viewBox');
  });

  test('a declared icon must ship in the package and in the files whitelist', () => {
    const withIcon = {
      id: 'notifier-demo',
      name: 'Demo',
      version: '1.0.0',
      hostApiVersion: '^1.0.0',
      kind: 'notifier',
      description: 'demo plugin',
      entry: 'index.js',
      icon: 'assets/icon.png',
      permissions: { network: ['api.example.com'] },
      configSchema: { type: 'object', properties: { token: { type: 'string' } } },
    };

    const missing = validateDir(
      writePlugin(tempDir(), {
        'package.json': {
          name: '@bangzi-dev/plugin-notifier-demo',
          version: '1.0.0',
          files: ['package.json', 'manifest.json', 'index.js', 'README.md'],
        },
        'manifest.json': withIcon,
      })
    );
    expect(missing.errors.join(' ')).toMatch(/manifest.icon "assets\/icon.png" is missing/);
    expect(missing.errors.join(' ')).toMatch(/files must list manifest.icon/);

    const packed = writePlugin(tempDir(), {
      'package.json': {
        name: '@bangzi-dev/plugin-notifier-demo',
        version: '1.0.0',
        files: ['package.json', 'manifest.json', 'index.js', 'README.md', 'assets/icon.png'],
      },
      'manifest.json': withIcon,
    });
    fs.mkdirSync(path.join(packed, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(packed, 'assets', 'icon.png'), 'not really a png');
    expect(validateDir(packed).errors).toEqual([]);
  });

  test('an icon that leaves the package is rejected', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'manifest.json': {
          id: 'notifier-demo',
          name: 'Demo',
          version: '1.0.0',
          hostApiVersion: '^1.0.0',
          kind: 'notifier',
          description: 'demo plugin',
          entry: 'index.js',
          icon: '../shadow.svg',
          permissions: { network: ['api.example.com'] },
          configSchema: { type: 'object', properties: { token: { type: 'string' } } },
        },
      })
    );
    expect(report.errors.join(' ')).toMatch(/manifest.icon .*must stay inside the package directory/);
  });

  test('a theme may declare its logo outside the root convention', () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'theme.css'), 'body { color: red; }\n');
    fs.writeFileSync(path.join(dir, 'assets', 'brand.webp'), 'x');
    fs.writeFileSync(path.join(dir, 'README.md'), '# Theme\n');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: '@bangzi-dev/plugin-theme-y',
        version: '1.0.0',
        files: ['package.json', 'manifest.json', 'README.md', 'theme.css', 'assets/brand.webp'],
      })
    );
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'theme-y',
        name: 'Y',
        version: '1.0.0',
        hostApiVersion: '^1.0.0',
        kind: 'theme',
        description: 'y',
        icon: 'assets/brand.webp',
      })
    );
    expect(validateDir(dir).errors).toEqual([]);
  });

  const endpointIndex =
    "module.exports = { notify: function (e, c) { var conn = host.net.connect({ host: c.host, port: c.port }); conn.close(); return { ok: true }; }, test: function (c) { return { ok: true }; } };";
  function endpointManifest(permissions, configSchema) {
    return {
      id: 'notifier-demo', name: 'Demo', version: '1.0.0', hostApiVersion: '^1.3.0', kind: 'notifier', description: 'demo plugin', entry: 'index.js',
      permissions,
      configSchema,
    };
  }
  const endpointSchema = { type: 'object', properties: { host: { type: 'string' }, port: { type: 'integer' } } };

  test('endpointFields permits a notifier with an empty hostname whitelist', () => {
    const report = validateDir(writePlugin(tempDir(), {
      'manifest.json': endpointManifest({ network: [], endpointFields: { host: 'host', port: 'port' } }, endpointSchema),
      'index.js': endpointIndex,
    }));
    expect(report.errors).toEqual([]);
  });

  test('endpointFields also permits an omitted hostname whitelist', () => {
    const report = validateDir(writePlugin(tempDir(), {
      'manifest.json': endpointManifest({ endpointFields: { host: 'host', port: 'port' } }, endpointSchema),
      'index.js': endpointIndex,
    }));
    expect(report.errors).toEqual([]);
  });

  test('endpointFields cannot be combined with a hostname whitelist', () => {
    const report = validateDir(writePlugin(tempDir(), {
      'manifest.json': endpointManifest({ network: ['api.example.com'], endpointFields: { host: 'host', port: 'port' } }, endpointSchema),
      'index.js': endpointIndex,
    }));
    expect(report.errors.join(' ')).toMatch(/endpointFields.*cannot be combined/);
  });

  test('endpointFields without a configSchema is reported, not a crash', () => {
    const manifest = endpointManifest({ endpointFields: { host: 'host', port: 'port' } }, undefined);
    delete manifest.configSchema;
    let report;
    expect(() => {
      report = validateDir(writePlugin(tempDir(), { 'manifest.json': manifest, 'index.js': endpointIndex }));
    }).not.toThrow();
    expect(report.errors.join(' ')).toMatch(/endpointFields|configSchema/);
  });

  test('endpointFields with a schema lacking properties is reported, not a crash', () => {
    let report;
    expect(() => {
      report = validateDir(writePlugin(tempDir(), {
        'manifest.json': endpointManifest({ endpointFields: { host: 'host', port: 'port' } }, { type: 'object' }),
        'index.js': endpointIndex,
      }));
    }).not.toThrow();
    expect(report.errors.join(' ')).toMatch(/endpointFields/);
  });

  test('endpointFields must name real schema properties of the right type', () => {
    const cases = [
      // Absent from the schema entirely.
      { type: 'object', properties: { other: { type: 'string' } } },
      // Inherited names must not count as declared properties.
      { type: 'object', properties: { port: { type: 'integer' } } },
      // Wrong shapes: the host reads a string and an integer at call time.
      { type: 'object', properties: { host: { type: 'integer' }, port: { type: 'integer' } } },
      { type: 'object', properties: { host: { type: 'string' }, port: { type: 'string' } } },
      { type: 'object', properties: { host: { type: 'string' }, port: { type: 'number' } } },
      // Endpoint fields must not be secret fields.
      { type: 'object', properties: { host: { type: 'string', format: 'password' }, port: { type: 'integer' } } },
      { type: 'object', properties: { host: { type: 'string' }, port: { type: 'integer', format: 'password' } } },
    ];
    for (const configSchema of cases) {
      const report = validateDir(writePlugin(tempDir(), {
        'manifest.json': endpointManifest({ endpointFields: { host: 'host', port: 'port' } }, configSchema),
        'index.js': endpointIndex,
      }));
      expect(report.errors.join(' ')).toMatch(/endpointFields/);
    }

    // Type lists that include the required type are fine.
    const report = validateDir(writePlugin(tempDir(), {
      'manifest.json': endpointManifest(
        { endpointFields: { host: 'host', port: 'port' } },
        { type: 'object', properties: { host: { type: ['string', 'null'] }, port: { type: ['integer', 'null'] } } }
      ),
      'index.js': endpointIndex,
    }));
    expect(report.errors).toEqual([]);
  });

  test('endpointFields names must be plain config property names', () => {
    for (const endpointFields of [
      { host: '__proto__', port: 'port' },
      { host: 'constructor', port: 'port' },
      { host: 'host', port: 'host' },
      { host: 'ho-st', port: 'port' },
      { host: 'host', port: '1port' },
    ]) {
      const report = validateDir(writePlugin(tempDir(), {
        'manifest.json': endpointManifest({ endpointFields }, endpointSchema),
        'index.js': endpointIndex,
      }));
      expect(report.errors.join(' ')).toMatch(/endpointFields/);
    }
  });

  test('an endpoint-scoped plugin may not use host.http', () => {
    const report = validateDir(writePlugin(tempDir(), {
      'manifest.json': endpointManifest({ endpointFields: { host: 'host', port: 'port' } }, endpointSchema),
      'index.js':
        "module.exports = { notify: function (e, c) { host.http.post('https://api.example.com/hook', { body: '{}' }); return { ok: true }; }, test: function (c) { return { ok: true }; } };",
    }));
    expect(report.errors.join(' ')).toMatch(/endpointFields|host\.http/);
  });

  test('a Node API in the entry file is rejected', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'index.js':
          "module.exports = { notify: function (e, c) { setTimeout(function () {}, 1); return { ok: true }; }, test: function (c) { return { ok: true }; } };",
      })
    );
    expect(report.errors.join(' ')).toMatch(/setTimeout/);
  });

  test('a host outside permissions.network is rejected', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'index.js':
          "module.exports = { notify: function (e, c) { host.http.post('https://evil.example.net/hook', { body: '{}' }); return { ok: true }; }, test: function (c) { return { ok: true }; } };",
      })
    );
    expect(report.errors.join(' ')).toMatch(/does not cover host "evil.example.net"/);
  });

  test('a runtime-built host needs a wildcard or an allowlist', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'index.js':
          "module.exports = { notify: function (e, c) { host.http.post('https://' + c.server + '/hook', { body: '{}' }); return { ok: true }; }, test: function (c) { return { ok: true }; } };",
      })
    );
    expect(report.errors.join(' ')).toMatch(/builds a request host at runtime/);
  });

  test('a version mismatch between package.json and manifest.json is rejected', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'package.json': {
          name: '@bangzi-dev/plugin-notifier-demo',
          version: '1.0.1',
          files: ['package.json', 'manifest.json', 'index.js', 'README.md'],
        },
      })
    );
    expect(report.errors.join(' ')).toMatch(/must equal manifest version/);
  });

  test('an incompatible hostApiVersion is rejected', () => {
    const report = validateDir(
      writePlugin(tempDir(), {
        'manifest.json': {
          id: 'notifier-demo',
          name: 'Demo',
          version: '1.0.0',
          hostApiVersion: '^2.0.0',
          kind: 'notifier',
          description: 'demo plugin',
          entry: 'index.js',
          permissions: { network: ['api.example.com'] },
          configSchema: { type: 'object', properties: {} },
        },
      })
    );
    expect(report.errors.join(' ')).toMatch(/does not accept host API \d+\.\d+\.\d+/);
  });

  test('a theme must not declare entry, configSchema or permissions', () => {
    const dir = tempDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'theme.css'), 'body { color: red; }\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# Theme\n');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: '@bangzi-dev/plugin-theme-x', version: '1.0.0', files: ['package.json', 'manifest.json', 'README.md', 'theme.css'] })
    );
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ id: 'theme-x', name: 'X', version: '1.0.0', hostApiVersion: '^1.0.0', kind: 'theme', description: 'x' })
    );
    expect(validateDir(dir).errors).toEqual([]);
  });

  test('semver range helpers', () => {
    expect(satisfies('1.0.0', '^1.0.0')).toBe(true);
    expect(satisfies('1.9.9', '^1.0.0')).toBe(true);
    expect(satisfies('2.0.0', '^1.0.0')).toBe(false);
    expect(satisfies('1.0.0', '>=1.0.0 <2.0.0')).toBe(true);
    expect(satisfies('1.2.0', '~1.1.0')).toBe(false);
    expect(satisfies('1.0.0', '*')).toBe(true);
    expect(satisfies('1.0.0', '1.0.0')).toBe(true);
  });

  test('whitelist matching supports wildcards but not the bare star', () => {
    expect(coversEntry('api.day.app', 'api.day.app')).toBe(true);
    expect(coversEntry('*.day.app', 'push.day.app')).toBe(true);
    expect(coversEntry('*.day.app', 'day.app')).toBe(false);
    expect(coversEntry('*.day.app', 'evil-day.app')).toBe(false);
    expect(hostAllowed(['*.day.app'], 'api.day.app')).toBe(true);
  });
});

describe('devkit mock host', () => {
  test('crypto uses byte-string semantics', () => {
    const host = createMockHost({});
    // 0xff must hash as one byte, not as the two-byte UTF-8 encoding of U+00FF.
    expect(host.crypto.sha1('\u00ff', 'hex')).toBe(nodeCrypto.createHash('sha1').update(Buffer.from([0xff])).digest('hex'));
    expect(host.crypto.hmacSha256('k', 'm', 'base64')).toBe(
      nodeCrypto.createHmac('sha256', Buffer.from('k')).update(Buffer.from('m')).digest('base64')
    );
    expect(host.crypto.base64decode(host.crypto.base64encode('\u00ff'))).toBe('\u00ff');
    expect(host.crypto.urlEncode('a b&c')).toBe('a%20b%26c');
    // A code unit above 255 has no byte to stand for, and the host refuses it
    // rather than digesting something the plugin never passed. A mock that
    // truncated instead would let a plugin pass here and fail on load.
    expect(() => host.crypto.sha256('price: 5€', 'hex')).toThrow();
    expect(() => host.crypto.hmacSha256('k', 'price: 5€', 'hex')).toThrow();
  });

  test('md5 and randomBytes follow the host contract', () => {
    const host = createMockHost({});
    expect(host.crypto.md5('abc', 'hex')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(host.crypto.md5('', 'hex')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(Buffer.from(host.crypto.md5('abc'), 'base64').toString('hex')).toBe('900150983cd24fb0d6963f7d28e17f72');

    const first = host.crypto.randomBytes(16, 'hex');
    expect(first).toHaveLength(32);
    expect(first).not.toBe(host.crypto.randomBytes(16, 'hex'));
    // Base64 is the default, and 12 bytes are exactly 16 characters.
    expect(host.crypto.randomBytes(12)).toHaveLength(16);
    // A nonce goes straight into a protocol field, so it has to stay inside the
    // base64 alphabet: printable, and never a comma or a colon.
    expect(host.crypto.randomBytes(24, 'base64')).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(() => host.crypto.randomBytes(0)).toThrow();
    expect(() => host.crypto.randomBytes(1025)).toThrow();
    expect(() => host.crypto.sha1('abc', 'rot13')).toThrow();
  });

  test('kv and config are namespaced and JSON round-tripped', () => {
    const host = createMockHost({ config: { token: 'abc' }, kv: { seen: 1 } });
    expect(host.config.get('token')).toBe('abc');
    expect(host.config.get('missing')).toBeUndefined();
    expect(host.kv.get('seen')).toBe(1);
    host.kv.set('seen', { count: 2 });
    expect(host.kv.get('seen')).toEqual({ count: 2 });
    host.kv.del('seen');
    expect(host.kv.get('seen')).toBeUndefined();
  });

  test('scripted HTTP responses are consumed in order', () => {
    const host = createMockHost({
      http: { responses: [{ status: 200, body: 'first' }, { status: 500, body: 'second' }] },
    });
    expect(host.http.get('https://example.com/a').body).toBe('first');
    expect(host.http.post('https://example.com/b', { body: 'x' }).status).toBe(500);
    expect(host.mock.requests.map((r) => r.method)).toEqual(['GET', 'POST']);
    expect(host.mock.requests[1].body).toBe('x');
  });

  test('sleep is capped at 5000 ms and recorded', () => {
    const host = createMockHost({});
    host.sleep(99999);
    expect(host.mock.sleeps).toEqual([5000]);
  });

  test('rejects an endpoint-only plugin trying to use another TCP destination', () => {
    const host = createMockHost({ net: { endpoint: true, endpointHost: 'mail.example.test', endpointPort: 587 } });
    expect(() => host.net.connect({ host: 'evil.example.test', port: 587 })).toThrow(/outside the configured endpoint/);
    expect(() => host.net.udp({ host: 'mail.example.test', port: 587, send: '' })).toThrow(/outside the configured endpoint/);
  });

  test('endpoint restrictions apply from endpointHost/endpointPort alone', () => {
    // The legacy `endpoint: true` flag must not be required: stating the
    // configured endpoint is enough, and forgetting the flag must not
    // silently turn the restriction off.
    const host = createMockHost({ net: { endpointHost: 'mail.example.test', endpointPort: 587 } });
    expect(() => host.net.connect({ host: 'mail.example.test', port: 465 })).toThrow(/outside the configured endpoint/);
    expect(() => host.net.udp({ host: 'mail.example.test', port: 587, send: '' })).toThrow(/outside the configured endpoint/);
  });

  test('endpoint-scoped plugins cannot use host.http in the mock either', () => {
    const host = createMockHost({ net: { endpointHost: 'mail.example.test', endpointPort: 587 } });
    expect(() => host.http.get('https://mail.example.test/')).toThrow(/HTTP is unavailable to endpoint-scoped plugins/);
    expect(() => host.http.post('https://evil.example.test/hook', { body: '{}' })).toThrow(/HTTP is unavailable/);
  });

  test('endpoint matching ignores case and a trailing root dot', () => {
    const host = createMockHost({
      net: {
        endpointHost: 'mail.example.test',
        endpointPort: 587,
        routes: {
          'mail.example.test:587': (ctl) => {
            ctl.push('220 ready\r\n');
          },
        },
      },
    });
    const conn = host.net.connect({ host: 'MAIL.example.test.', port: 587 });
    expect(host.mock.connections).toHaveLength(1);
    conn.close();
  });

  test('tcp routes replay bytes and expose writes', () => {
    const seen = [];
    const host = createMockHost({
      net: {
        routes: {
          '127.0.0.1:9': (ctl) => {
            ctl.push(Buffer.from([1, 2, 3]));
            ctl.onWrite((buf) => {
              seen.push(buf.toString('utf8'));
              ctl.push(Buffer.from('pong'));
            });
          },
        },
      },
    });
    const conn = host.net.connect({ host: '127.0.0.1', port: 9 });
    expect(conn.read(3)).toBe(Buffer.from([1, 2, 3]).toString('base64'));
    expect(conn.read(3)).toBe(null);
    conn.write(Buffer.from('ping').toString('base64'));
    expect(seen).toEqual(['ping']);
    expect(conn.read(4)).toBe(Buffer.from('pong').toString('base64'));
    conn.close();
    expect(host.mock.connections.length).toBe(1);
  });
});

// The devkit is the one published member the host never unpacks, so the plugin file
// rules say nothing about what it ships. These are the config half of the promise;
// `bun run check:pack` reads the tarball npm would actually build.
describe('workspace packing', () => {
  const ROOT = path.join(__dirname, '..');
  const root = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  // A glob is `packages/*`, which the plugin rules already cover.
  const members = (root.workspaces || []).filter((entry) => !entry.includes('*'));

  function pkgOf(member) {
    return JSON.parse(fs.readFileSync(path.join(ROOT, member, 'package.json'), 'utf8'));
  }

  test('the repository root cannot be published', () => {
    expect(root.private).toBe(true);
  });

  test('the shared runtime cannot be published', () => {
    // It is inlined into a check's entry at build time. A published copy would only
    // offer a dependency the sandbox has no loader for and the validator rejects.
    expect(pkgOf('runtime').private).toBe(true);
  });

  test('a published member ships an allowlist it can honour', () => {
    for (const member of members) {
      const pkg = pkgOf(member);
      if (pkg.private) continue;
      // An absent `files` would publish the whole directory, README and all.
      expect(Array.isArray(pkg.files)).toBe(true);
      for (const file of pkg.files) {
        expect(fs.existsSync(path.join(ROOT, member, file))).toBe(true);
      }
      // `bunx bangzi-plugin-validate` is how CI and the docs run the validator, so
      // the file behind the bin name has to be one of the declared ones.
      for (const target of Object.values(pkg.bin || {})) {
        expect(pkg.files.includes(String(target).replace(/^\.\//, ''))).toBe(true);
      }
    }
  });
});
