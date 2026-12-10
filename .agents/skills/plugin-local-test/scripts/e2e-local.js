// Drive a locally running Bangzi instance through a real plugin test:
// patch settings (indexUrl + pluginRegistry), browse the market, install
// each configured plugin, enable it, create a channel, and hit test.
//
// Env:
//   BANGZI_API        base URL of the instance (default http://127.0.0.1:18081)
//   INDEX_URL         market index URL to configure (required)
//   PLUGIN_REGISTRY   npm registry URL to configure (required)
//   CONFIGS_JSON      path to a JSON object { "<plugin-id>": { ...config } }
//                     (required; see assets/example-configs.json). A config
//                     value of "AUTO" for an ntfy `topic` is replaced with a
//                     random topic so the one credential-free success path
//                     can be exercised.
//   VERSIONS_JSON     optional path to { "<plugin-id>": "<version>" }
//                     (default "1.0.0" for every plugin)
//
// Exit code is non-zero only when install/enable/channel creation fails.
// A test result of ok:false is reported, not fatal: with fake credentials
// the service's own error is the expected, informative outcome.
'use strict';
const fs = require('node:fs');

const API = process.env.BANGZI_API || 'http://127.0.0.1:18081';
const INDEX_URL = process.env.INDEX_URL;
const PLUGIN_REGISTRY = process.env.PLUGIN_REGISTRY;
const CONFIGS_JSON = process.env.CONFIGS_JSON;
if (!INDEX_URL || !PLUGIN_REGISTRY || !CONFIGS_JSON) {
  console.error('error: INDEX_URL, PLUGIN_REGISTRY and CONFIGS_JSON are required');
  process.exit(2);
}
const configs = JSON.parse(fs.readFileSync(CONFIGS_JSON, 'utf8'));
const versions = process.env.VERSIONS_JSON
  ? JSON.parse(fs.readFileSync(process.env.VERSIONS_JSON, 'utf8'))
  : {};
const IDS = Object.keys(configs);

async function call(method, p, body) {
  const res = await fetch(API + p, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw text */ }
  return { status: res.status, json, text };
}

function resolveConfig(id) {
  const cfg = Object.assign({}, configs[id]);
  if (cfg.topic === 'AUTO') {
    cfg.topic = 'bangzi-e2e-' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
  }
  return cfg;
}

let failures = 0;

const settings = await call('GET', '/api/v1/settings');
if (settings.status !== 200) {
  console.error(`error: GET /settings -> HTTP ${settings.status}: ${settings.text.slice(0, 200)}`);
  process.exit(1);
}
const put = await call('PUT', '/api/v1/settings', Object.assign({}, settings.json, {
  indexUrl: INDEX_URL,
  pluginRegistry: PLUGIN_REGISTRY,
}));
console.log(`settings: HTTP ${put.status} indexUrl=${put.json && put.json.indexUrl} pluginRegistry=${put.json && put.json.pluginRegistry}`);

const market = await call('GET', '/api/v1/market');
const entries = (market.json && market.json.plugins) || [];
console.log(`market: HTTP ${market.status} entries=${entries.length}`);
for (const id of IDS) {
  const e = entries.find((x) => x.id === id);
  console.log(`  market ${id}: ${e ? `FOUND v${e.version} source=${e.source}` : 'MISSING'}`);
  if (!e) failures++;
}

for (const id of IDS) {
  const ins = await call('POST', '/api/v1/market/install', { id, version: versions[id] || '1.0.0' });
  console.log(`install ${id}: HTTP ${ins.status}${ins.status >= 300 ? ' ' + (((ins.json && ins.json.error) || ins.text).slice(0, 300)) : ''}`);
  if (ins.status >= 300) { failures++; continue; }

  const en = await call('POST', `/api/v1/plugins/${id}/enabled`, { enabled: true });
  console.log(`  enabled: HTTP ${en.status}`);

  const ch = await call('POST', '/api/v1/channels', {
    name: 'probe-' + id, type: 'plugin', pluginId: id, config: resolveConfig(id),
  });
  const cid = ch.json && ch.json.id;
  console.log(`  channel: HTTP ${ch.status} id=${cid}${ch.status >= 300 ? ' ' + (((ch.json && ch.json.error) || ch.text).slice(0, 300)) : ''}`);
  if (!cid) { failures++; continue; }

  const t0 = Date.now();
  const t = await call('POST', `/api/v1/channels/${cid}/test`);
  console.log(`  TEST ${id}: HTTP ${t.status} ${JSON.stringify(t.json)} (${Date.now() - t0}ms)`);
}

process.exit(failures ? 1 : 0);
