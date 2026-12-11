#!/usr/bin/env node
'use strict';

// Verifies registry.json against the packages on disk. Official entries are
// generated from the package declarations (see generate-registry.js), so the
// core check is freshness: recomputing the entries must reproduce the
// committed ones, integrity pins and community entries carried through.
// A stale registry fails here with the command that regenerates it. The
// remaining checks are the index's own shape rules — sorted unique ids,
// required fields, pin format, servable icon paths, i18n shape — which
// generation alone does not guarantee for hand-carried community entries.
// Runs in CI and as part of `bun test`.

const fs = require('node:fs');
const path = require('node:path');

const { iconPathProblem } = require('@bangzi-dev/devkit/validate');
const { validateI18n } = require('@bangzi-dev/devkit/i18n');
const { generateRegistry } = require('./generate-registry.js');
const { ordered } = require('./update-integrity.js');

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
    // pinned to the declarations by the freshness comparison below.
    if (entry.i18n !== undefined) {
      const checked = validateI18n(entry.i18n, entry, 'registry.json: entry "' + entry.id + '" i18n');
      for (const error of checked.errors) errors.push(error);
    }

    // Official entries are generated, never edited: any field that disagrees
    // with the declarations is stale output, and the fix is regeneration, not
    // a hand edit here. Community entries have no package to generate from
    // and are carried through untouched, so they are exempt by construction.
    if (entry.source !== 'official') continue;
    const dir = path.join(ROOT, 'packages', entry.id);
    if (!fs.existsSync(dir)) {
      errors.push('registry.json: official entry "' + entry.id + '" has no packages/' + entry.id + ' directory');
      continue;
    }
  }

  // Freshness is judged on the whole entry list at once: the generated list
  // (pins carried forward, community entries preserved) must equal the
  // committed one. The first differing id is named so the failure points at
  // the declaration that moved.
  let expected = null;
  try {
    expected = generateRegistry(registry).plugins;
  } catch (error) {
    errors.push('registry.json: cannot recompute entries from the declarations: ' + error.message);
  }
  if (expected) {
    const committed = registry.plugins.map(ordered);
    if (JSON.stringify(committed) !== JSON.stringify(expected)) {
      const byId = new Map(committed.map((entry) => [entry.id, entry]));
      const expectedById = new Map(expected.map((entry) => [entry.id, entry]));
      const ids = [...new Set([...byId.keys(), ...expectedById.keys()])].sort();
      const stale = ids.find(
        (id) => JSON.stringify(byId.get(id)) !== JSON.stringify(expectedById.get(id)),
      );
      errors.push(
        'registry.json: entry "' +
          (stale || '?') +
          '" does not match the package declarations — run `bun run registry:gen` and commit the result',
      );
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
