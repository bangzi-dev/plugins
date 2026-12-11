#!/usr/bin/env node
'use strict';

// Renders registry.json's official entries from the declarations that already
// produce each manifest: plugin.json for the host-facing fields, package.json
// for the npm-owned ones (version, author, homepage, the package name the
// entry's npmPackage must equal). registry.json is committed and served from
// main, so — unlike manifest.json — generation is an explicit step
// (`bun run registry:gen`) rather than part of `bun run build`: a build that
// quietly rewrote the committed index in the CI workspace would let a stale
// registry.json pass every check and land on main unnoticed. check-registry
// instead recomputes the same entries and diffs them against the committed
// file, so forgetting this step fails CI with the command that fixes it.
//
// Two fields generation must not invent:
//
//   integrity — the pin describes the tarball npm published, which only exists
//     after the publish workflow runs. Generation carries the previous pin
//     forward by id (across a version bump it is stale-but-present, exactly
//     like a hand edit that kept the field; the publish bot re-pins from npm
//     the moment the new tarball exists, and check:integrity verifies it).
//
//   updatedAt — preserved while the entries are unchanged, so regenerating an
//     up-to-date registry is a byte-identical no-op; a real entry change stamps
//     the time of the commit that caused it.
//
// Community entries (source !== 'official') have no package directory to
// generate from, so they pass through untouched, as do any fields this script
// does not know about (see ordered() in update-integrity.js).

const fs = require('node:fs');
const path = require('node:path');

const { declarationFor, packageIds } = require('./build.js');
const { ordered } = require('./update-integrity.js');

const ROOT = path.join(__dirname, '..');
const PACKAGES = path.join(ROOT, 'packages');
const REGISTRY = path.join(ROOT, 'registry.json');

// Mirrors SUPPORTED_VERSION in check-registry.js: the schema version a
// registry with no predecessor starts at.
const REGISTRY_VERSION = 2;

function registryEntryFor(dir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const decl = declarationFor(dir);
  return {
    id: decl.id,
    name: decl.name,
    version: pkg.version,
    description: decl.description ?? pkg.description,
    ...(decl.i18n ? { i18n: decl.i18n } : {}),
    author: pkg.author,
    npmPackage: pkg.name,
    source: 'official',
    kind: decl.kind,
    hostApiVersion: decl.hostApiVersion,
    homepage: pkg.homepage,
    ...(decl.icon ? { icon: `packages/${decl.id}/${decl.icon}` } : {}),
  };
}

function generateRegistry(existing) {
  const previous = existing && Array.isArray(existing.plugins) ? existing.plugins : [];
  const previousById = new Map(previous.map((entry) => [entry.id, entry]));

  const official = packageIds().map((id) => {
    const entry = registryEntryFor(path.join(PACKAGES, id));
    const carried = previousById.get(entry.id);
    if (carried && carried.integrity) entry.integrity = carried.integrity;
    return entry;
  });
  const officialIds = new Set(official.map((entry) => entry.id));
  const community = previous.filter((entry) => entry.source !== 'official' && !officialIds.has(entry.id));

  const plugins = [...official, ...community]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(ordered);

  const unchanged =
    existing !== null &&
    typeof existing === 'object' &&
    JSON.stringify(plugins) === JSON.stringify(previous.map(ordered));

  return {
    version: existing && typeof existing.version === 'number' ? existing.version : REGISTRY_VERSION,
    updatedAt: unchanged ? existing.updatedAt : new Date().toISOString(),
    plugins,
  };
}

function main() {
  const existing = fs.existsSync(REGISTRY) ? JSON.parse(fs.readFileSync(REGISTRY, 'utf8')) : null;
  const registry = generateRegistry(existing);
  const contents = JSON.stringify(registry, null, 2) + '\n';
  const previous = fs.existsSync(REGISTRY) ? fs.readFileSync(REGISTRY, 'utf8') : null;
  if (previous !== contents) fs.writeFileSync(REGISTRY, contents, 'utf8');
  console.log(
    `registry: ${registry.plugins.length} entries${previous === contents ? ' (unchanged)' : ', updatedAt ' + registry.updatedAt}`,
  );
}

module.exports = { registryEntryFor, generateRegistry, REGISTRY_VERSION };

if (require.main === module) main();
