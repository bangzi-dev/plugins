#!/usr/bin/env node
'use strict';

// Verifies registry.json against the packages on disk: every entry must have a
// package directory whose manifest and npm version match, and every package
// directory must be catalogued. Runs in CI and as part of `bun test`.

const fs = require('node:fs');
const path = require('node:path');

const { iconPathProblem } = require('@bangzi-dev/devkit/validate');
const { validateI18n, i18nEqual } = require('@bangzi-dev/devkit/i18n');

const ROOT = path.resolve(__dirname, '..');
// The schema version this host understands. Version 2 added the per-entry
// integrity pin, and the host refuses a version 2 entry without one, so an index
// that claims 2 has to satisfy it here rather than at install time.
const SUPPORTED_VERSION = 2;
// The shape the host parses: "sha256:" and sixty-four hex characters.
const INTEGRITY = /^sha256:[0-9a-f]{64}$/;
const REQUIRED_FIELDS = [
  'id',
  'name',
  'version',
  'description',
  'author',
  'npmPackage',
  'source',
  'kind',
  'hostApiVersion',
  'homepage',
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function packageDirs() {
  const dir = path.join(ROOT, 'packages');
  return fs
    .readdirSync(dir)
    .map((name) => path.join(dir, name))
    .filter((entry) => fs.statSync(entry).isDirectory())
    .sort();
}

// integrityProblemFor is the schema rule in one place, so the test can drive it
// with synthetic entries instead of a whole registry: a version 2 index exists to
// pin artifacts, and the host refuses an install whose entry has no pin.
function integrityProblemFor(entry, version) {
  if (entry.integrity !== undefined && !INTEGRITY.test(entry.integrity)) {
    return 'integrity is not "sha256:<64 hex>"';
  }
  if (version >= 2 && entry.integrity === undefined) {
    return 'needs integrity "sha256:<64 hex>" at schema version ' + version;
  }
  return null;
}

function checkRegistry() {
  const errors = [];
  const registry = readJson(path.join(ROOT, 'registry.json'));

  if (typeof registry.version !== 'number') errors.push('registry.json: top-level "version" must be a number');
  if (registry.version > SUPPORTED_VERSION) {
    errors.push(
      'registry.json: schema version ' + registry.version + ' is newer than ' + SUPPORTED_VERSION + ', which is the newest bangzi reads'
    );
  }
  if (typeof registry.updatedAt !== 'string' || registry.updatedAt === '') {
    errors.push('registry.json: top-level "updatedAt" must be a non-empty string');
  }
  if (!Array.isArray(registry.plugins)) {
    errors.push('registry.json: "plugins" must be an array');
    return { errors, registry };
  }

  const ids = registry.plugins.map((entry) => entry.id);
  const sorted = ids.slice().sort();
  if (ids.join('|') !== sorted.join('|')) {
    errors.push('registry.json: entries must be sorted by id (got ' + ids.join(', ') + ')');
  }

  const seen = new Set();
  for (const entry of registry.plugins) {
    for (const field of REQUIRED_FIELDS) {
      if (typeof entry[field] !== 'string' || entry[field] === '') {
        errors.push('registry.json: entry "' + (entry.id || '?') + '" is missing a non-empty "' + field + '"');
      }
    }
    if (entry.source !== 'official' && entry.source !== 'community') {
      errors.push('registry.json: entry "' + entry.id + '" has an unknown source "' + entry.source + '"');
    }
    if (seen.has(entry.id)) errors.push('registry.json: duplicate id "' + entry.id + '"');
    seen.add(entry.id);

    const integrityProblem = integrityProblemFor(entry, registry.version);
    if (integrityProblem) errors.push('registry.json: entry "' + (entry.id || '?') + '" ' + integrityProblem);

    // The icon is optional and relative to the index itself, which is what lets a
    // mirror of registry.json keep resolving. The host only ever builds a URL on
    // the index origin, so the file has to be in this repository.
    if (entry.icon !== undefined && entry.icon !== '') {
      const problem = iconPathProblem(entry.icon);
      if (problem) {
        errors.push('registry.json: entry "' + entry.id + '" icon ' + problem);
      } else if (!fs.existsSync(path.join(ROOT, entry.icon))) {
        errors.push('registry.json: entry "' + entry.id + '" icon "' + entry.icon + '" has no file in the repository');
      }
    }

    // The index carries the table so the market page can localize without fetching a
    // package. Only its shape is checked here; an official entry's contents are
    // compared against the manifest below, which is where configSchema lives.
    if (entry.i18n !== undefined) {
      const checked = validateI18n(entry.i18n, entry, 'registry.json: entry "' + entry.id + '" i18n');
      for (const error of checked.errors) errors.push(error);
    }

    if (entry.source !== 'official') continue;

    const dir = path.join(ROOT, 'packages', entry.id);
    if (!fs.existsSync(dir)) {
      errors.push('registry.json: official entry "' + entry.id + '" has no packages/' + entry.id + ' directory');
      continue;
    }
    const manifest = readJson(path.join(dir, 'manifest.json'));
    const pkg = readJson(path.join(dir, 'package.json'));
    if (manifest.version !== entry.version) {
      errors.push('registry.json: "' + entry.id + '" version ' + entry.version + ' != manifest version ' + manifest.version);
    }
    if (pkg.version !== entry.version) {
      errors.push('registry.json: "' + entry.id + '" version ' + entry.version + ' != package.json version ' + pkg.version);
    }
    if (pkg.name !== entry.npmPackage) {
      errors.push('registry.json: "' + entry.id + '" npmPackage ' + entry.npmPackage + ' != package name ' + pkg.name);
    }
    if (manifest.kind !== entry.kind) {
      errors.push('registry.json: "' + entry.id + '" kind ' + entry.kind + ' != manifest kind ' + manifest.kind);
    }
    if (manifest.hostApiVersion !== entry.hostApiVersion) {
      errors.push(
        'registry.json: "' + entry.id + '" hostApiVersion ' + entry.hostApiVersion + ' != manifest ' + manifest.hostApiVersion
      );
    }
    // Two copies of one table is the drift that shows a different name on the market
    // page than on the card of the plugin it just installed. The English fields are
    // compared for the same reason: they are what the table falls back on.
    if (manifest.name !== entry.name) {
      errors.push('registry.json: "' + entry.id + '" name ' + entry.name + ' != manifest ' + manifest.name);
    }
    if (manifest.description !== entry.description) {
      errors.push('registry.json: "' + entry.id + '" description differs from packages/' + entry.id + '/manifest.json');
    }
    if (!i18nEqual(manifest.i18n, entry.i18n)) {
      errors.push('registry.json: "' + entry.id + '" i18n differs from packages/' + entry.id + '/manifest.json');
    }
  }

  for (const dir of packageDirs()) {
    const id = path.basename(dir);
    if (!seen.has(id)) errors.push('packages/' + id + ' is not catalogued in registry.json');
  }

  return { errors, registry };
}

function main() {
  const { errors, registry } = checkRegistry();
  for (const error of errors) console.error('error: ' + error);
  console.log(registry.plugins.length + ' registry entries checked, ' + errors.length + ' problem(s)');
  process.exit(errors.length > 0 ? 1 : 0);
}

module.exports = { checkRegistry, REQUIRED_FIELDS, integrityProblemFor, SUPPORTED_VERSION };

if (require.main === module) main();
