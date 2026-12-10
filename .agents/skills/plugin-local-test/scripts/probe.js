// Run one built plugin outside the app against its real endpoint with
// fake credentials: loads index.js with a host whose http.post is a
// synchronous curl (plugins are synchronous by contract), then calls
// test() or notify() once and prints the outcome.
//
// Env:
//   PROBE_PLUGIN_DIR    packages/<id> directory (required; index.js must
//                       already be built — run `bun run build <id>` first)
//   PROBE_CONFIG_JSON   path to a JSON config object for the plugin (required)
//   PROBE_MODE          "test" (default) or "notify"
//
// A service-shaped error (the vendor's own auth/not-found words) is the
// expected outcome with fake credentials; see the SKILL.md result table.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const DIR = process.env.PROBE_PLUGIN_DIR;
const CONFIG = process.env.PROBE_CONFIG_JSON;
const MODE = process.env.PROBE_MODE || 'test';
if (!DIR || !CONFIG) {
  console.error('error: PROBE_PLUGIN_DIR and PROBE_CONFIG_JSON are required');
  process.exit(2);
}
const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));

function byteBuf(s) { return Buffer.from(String(s), 'latin1'); }
const hostCrypto = {
  hmacSha256: (k, m, e) => crypto.createHmac('sha256', byteBuf(k)).update(byteBuf(m)).digest(e || 'base64'),
  sha256: (m, e) => crypto.createHash('sha256').update(byteBuf(m)).digest(e || 'base64'),
  sha1: (m, e) => crypto.createHash('sha1').update(byteBuf(m)).digest(e || 'base64'),
  md5: (m, e) => crypto.createHash('md5').update(byteBuf(m)).digest(e || 'base64'),
  randomBytes: (n, e) => crypto.randomBytes(n).toString(e || 'base64'),
  base64encode: (s) => byteBuf(s).toString('base64'),
  base64decode: (s) => Buffer.from(String(s), 'base64').toString('latin1'),
  urlEncode: (s) => encodeURIComponent(String(s)),
};

function syncPost(url, opts) {
  const o = opts || {};
  const args = ['-sS', '-X', 'POST', url, '-w', '\n%{http_code}'];
  for (const [k, v] of Object.entries(o.headers || {})) args.push('-H', k + ': ' + v);
  if (o.body !== undefined) args.push('--data-binary', '@-');
  const out = execFileSync('curl', args, {
    input: o.body || '', encoding: 'utf8', timeout: 20000, maxBuffer: 1 << 20,
  });
  const idx = out.lastIndexOf('\n');
  return { status: parseInt(out.slice(idx + 1), 10), body: out.slice(0, idx), headers: {} };
}

const host = {
  http: { post: syncPost, get: syncPost },
  crypto: hostCrypto,
  config: { get: () => undefined },
  kv: { get: () => undefined, set: () => {}, del: () => {} },
  log: { info: () => {}, warn: () => {}, error: () => {} },
  util: { now: () => Date.now() },
  net: {},
  sleep: () => {},
};

const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));
const code = fs.readFileSync(path.join(DIR, manifest.entry || 'index.js'), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', 'host', code)(mod, mod.exports, host);
const plugin = mod.exports;

const EVENT = {
  type: 'down',
  monitor: { id: 'probe-m1', name: 'API', url: 'https://api.example.com', kind: 'http' },
  check: { status: 'down', latencyMs: 1234, statusCode: 502, error: 'bad gateway' },
  incident: { startedAt: '2026-12-10T00:00:00Z', consecutiveFailures: 3 },
  occurredAt: '2026-12-10T00:00:00Z',
  probe: 'local',
};

const t0 = Date.now();
try {
  const result = MODE === 'notify' ? plugin.notify(EVENT, config) : plugin.test(config);
  console.log(`OK (${Date.now() - t0}ms): ${JSON.stringify(result)}`);
} catch (err) {
  console.log(`ERR (${Date.now() - t0}ms): ${String(err.message || err).split('\n')[0]}`);
}
