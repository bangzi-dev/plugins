#!/usr/bin/env node
'use strict';

// Pins every registry entry to the exact tarball npm published.
//
// The host refuses to install an artifact whose bytes do not match the
// registry's `integrity` field, so the field has to describe what is actually on
// the registry rather than what this checkout would pack. Those differ the
// moment the working tree moves ahead of a release -- a file added after the
// last publish changes the tarball -- so the only honest source is the published
// artifact itself.
//
//   bun run scripts/update-integrity.js           # fill or refresh every entry
//   bun run scripts/update-integrity.js notifier-bark# one or more ids
//   bun run scripts/update-integrity.js --check   # fail if a pin is stale
//
// A version npm does not have yet is reported and skipped, not failed: a release
// pull request moves registry.json and the package together, and the publish
// workflow pins the tarball the moment it exists.
//
// --check is for CI: it downloads every published tarball and fails on the first
// entry whose pin disagrees, which is what keeps a hand-edited registry.json
// from quietly weakening an install.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const REGISTRY = path.join(ROOT, 'registry.json');
const REGISTRY_URL = process.env.NPM_REGISTRY_URL || 'https://registry.npmjs.org';

// The order the host's JSON decoder does not care about and a reader does:
// `integrity` sits next to the version it pins.
const ENTRY_ORDER = [
  'id',
  'name',
  'version',
  'description',
  'i18n',
  'author',
  'npmPackage',
  'source',
  'kind',
  'hostApiVersion',
  'integrity',
  'homepage',
  'icon',
];

function ordered(entry) {
  const out = {};
  for (const key of ENTRY_ORDER) if (entry[key] !== undefined) out[key] = entry[key];
  // Anything the list above does not know about still has to survive a rewrite.
  for (const key of Object.keys(entry)) if (out[key] === undefined) out[key] = entry[key];
  return out;
}

function sha256(buffer) {
  return 'sha256:' + crypto.createHash('sha256').update(buffer).digest('hex');
}

// One version's manifest is small; asking for the whole package would download
// every version's metadata to read one dist entry.
async function publishedTarball(entry) {
  const url = REGISTRY_URL + '/' + encodeURIComponent(entry.npmPackage) + '/' + encodeURIComponent(entry.version);
  const meta = await fetch(url, { headers: { accept: 'application/json' } });
  if (meta.status === 404) return null;
  if (!meta.ok) throw new Error(entry.npmPackage + '@' + entry.version + ': metadata request failed with ' + meta.status);
  const body = await meta.json();
  const tarball = body.dist && body.dist.tarball;
  if (!tarball) throw new Error(entry.npmPackage + '@' + entry.version + ': metadata carries no dist.tarball');

  const download = await fetch(tarball);
  if (!download.ok) throw new Error(entry.npmPackage + '@' + entry.version + ': tarball download failed with ' + download.status);
  return sha256(Buffer.from(await download.arrayBuffer()));
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const ids = args.filter((arg) => !arg.startsWith('--'));

  const registry = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
  const targets = registry.plugins.filter((entry) => ids.length === 0 || ids.includes(entry.id));
  if (targets.length === 0) {
    console.error('error: no registry entry matches ' + ids.join(', '));
    process.exit(1);
  }

  const stale = [];
  const unpublished = [];
  let changed = 0;

  for (const entry of targets) {
    const digest = await publishedTarball(entry);
    if (digest === null) {
      unpublished.push(entry.id + '@' + entry.version);
      continue;
    }
    if (entry.integrity === digest) continue;
    if (check) {
      stale.push(entry.id + '@' + entry.version + ' is ' + (entry.integrity || 'unpinned') + ', npm has ' + digest);
      continue;
    }
    entry.integrity = digest;
    changed += 1;
    console.log('pin  ' + entry.id + '@' + entry.version + ' ' + digest);
  }

  for (const name of unpublished) console.log('wait ' + name + ' is not published yet');

  if (check) {
    for (const problem of stale) console.error('error: ' + problem);
    console.log(
      targets.length + ' entries checked, ' + unpublished.length + ' not published yet, ' + stale.length + ' stale pin(s)'
    );
    process.exit(stale.length > 0 ? 1 : 0);
  }

  if (changed > 0) {
    registry.plugins = registry.plugins.map(ordered);
    fs.writeFileSync(REGISTRY, JSON.stringify(registry, null, 2) + '\n');
  }
  console.log(changed + ' pin(s) written, ' + unpublished.length + ' not published yet');
}

module.exports = { sha256, ordered, ENTRY_ORDER };

if (require.main === module) {
  main().catch((error) => {
    console.error('error: ' + error.message);
    process.exit(1);
  });
}
