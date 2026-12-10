#!/usr/bin/env node
'use strict';

// Checks every package's CHANGELOG.md against the version it ships.
//
//   bun run scripts/check-changelog.js                 # every package
//   bun run scripts/check-changelog.js notifier-bark notifier-dingtalk   # named packages
//   bun run scripts/check-changelog.js --changed <ref> # every package, plus the
//                                                      # PR gate: a version that
//                                                      # moved since <ref> needs
//                                                      # its CHANGELOG.md touched
//                                                      # in the same change
//
// The format is Keep a Changelog: an [Unreleased] section on top, then one
// `## [x.y.z] - YYYY-MM-DD` section per release, newest first. The topmost
// release has to be the version in package.json/manifest.json, so a bump that
// forgets its changelog entry fails here even before the diff gate sees it --
// and the diff gate still catches the PR that bumps a version and leaves the
// changelog for later, which is the case an after-the-fact check cannot see.
//
// CHANGELOG.md deliberately stays out of each package's `files`: npm would
// ship it in the tarball and the host's unpack whitelist would refuse the
// install. It is a repository record, not a shipped asset.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PACKAGES = path.join(ROOT, 'packages');

const HEADING = /^##\s+\[([^\]]+)\](?:\s+-\s+(\S+))?\s*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function parseSemver(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value));
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : null };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  // A release outranks any of its prereleases.
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const xa = pa.pre[i];
    const xb = pb.pre[i];
    if (xa === undefined) return -1;
    if (xb === undefined) return 1;
    const na = /^\d+$/.test(xa) ? Number(xa) : null;
    const nb = /^\d+$/.test(xb) ? Number(xb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (xa !== xb) {
      return xa < xb ? -1 : 1;
    }
  }
  return 0;
}

function validDate(text) {
  if (!DATE.test(text || '')) return false;
  const d = new Date(text + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
}

// Parses one CHANGELOG.md into its release headings and reports the shape
// problems that make it unusable as the per-plugin record: no [Unreleased]
// section, a release section that announces no version or no date, an empty
// section, a duplicated or out-of-order version, or a topmost release that is
// not the version the package currently declares.
function parseChangelog(content, currentVersion, label) {
  const errors = [];
  const lines = String(content).split('\n');
  const sections = [];

  lines.forEach((line, index) => {
    const m = HEADING.exec(line);
    if (m) sections.push({ name: m[1], date: m[2] || null, line: index + 1, body: [] });
    else if (sections.length) sections[sections.length - 1].body.push(line);
  });

  if (!sections.length) {
    errors.push(label + ': no "## [Unreleased]" or release sections found');
    return { errors, sections };
  }

  const first = sections[0];
  if (first.name !== 'Unreleased') {
    errors.push(label + ': the first section must be "## [Unreleased]" (got "## [' + first.name + ']")');
  }

  const releases = [];
  const seen = new Set();
  let previous = null;
  for (const section of sections) {
    if (section.name === 'Unreleased') {
      if (section !== first) {
        errors.push(label + ': "## [Unreleased]" appears more than once (line ' + section.line + ')');
      }
      continue;
    }
    if (!parseSemver(section.name)) {
      errors.push(label + ': section "## [' + section.name + ']" (line ' + section.line + ') is not a valid version');
      continue;
    }
    if (!validDate(section.date)) {
      errors.push(
        label + ': section "## [' + section.name + ']" needs a date like "## [' + section.name + '] - YYYY-MM-DD" (line ' + section.line + ')'
      );
    }
    if (seen.has(section.name)) {
      errors.push(label + ': duplicate release section "## [' + section.name + ']"');
    }
    seen.add(section.name);
    if (previous !== null && compareSemver(section.name, previous) >= 0) {
      errors.push(
        label + ': release sections must be newest first ("## [' + section.name + ']" follows "## [' + previous + ']")'
      );
    }
    previous = section.name;
    if (!section.body.some((line) => line.trim() !== '')) {
      errors.push(label + ': release section "## [' + section.name + ']" is empty');
    }
    releases.push(section);
  }

  if (currentVersion) {
    if (!seen.has(currentVersion)) {
      errors.push(
        label + ': no release section for the current version ' + currentVersion +
          ' -- move the [Unreleased] notes into a "## [' + currentVersion + '] - YYYY-MM-DD" section'
      );
    } else if (releases.length && releases[0].name !== currentVersion) {
      errors.push(
        label + ': the topmost release is "## [' + releases[0].name + ']" but the package is at ' + currentVersion +
          ' -- release sections must be newest first'
      );
    }
  }

  return { errors, sections };
}

function packageDirs() {
  if (!fs.existsSync(PACKAGES)) return [];
  return fs
    .readdirSync(PACKAGES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

// The structural check for one package directory.
function checkPackage(id) {
  const errors = [];
  const dir = path.join(PACKAGES, id);
  const label = 'packages/' + id + '/CHANGELOG.md';

  let pkg = null;
  let manifest = null;
  try {
    pkg = readJson(path.join(dir, 'package.json'));
  } catch (err) {
    errors.push('packages/' + id + ': package.json is unreadable (' + err.message + ')');
  }
  try {
    manifest = readJson(path.join(dir, 'manifest.json'));
  } catch (err) {
    errors.push('packages/' + id + ': manifest.json is unreadable (' + err.message + ')');
  }
  if (pkg && manifest && pkg.version !== manifest.version) {
    errors.push(
      'packages/' + id + ': package.json version "' + pkg.version + '" != manifest version "' + manifest.version + '"'
    );
  }
  // Shipping the changelog would put a file the host rejects at unpack into
  // the tarball, so its presence in `files` is an install failure in waiting.
  if (pkg && Array.isArray(pkg.files) && pkg.files.indexOf('CHANGELOG.md') >= 0) {
    errors.push('packages/' + id + ': package.json files must not list CHANGELOG.md (the host rejects it at unpack)');
  }

  const file = path.join(dir, 'CHANGELOG.md');
  if (!fs.existsSync(file)) {
    errors.push(label + ' is missing -- every plugin keeps its own changelog next to its manifest');
    return errors;
  }
  const content = fs.readFileSync(file, 'utf8');
  if (content.trim() === '') {
    errors.push(label + ' is empty');
    return errors;
  }
  const currentVersion = pkg ? pkg.version : null;
  for (const error of parseChangelog(content, currentVersion, label).errors) errors.push(error);
  return errors;
}

function checkChangelog(ids) {
  const wanted = ids && ids.length ? ids : packageDirs();
  const errors = [];
  for (const id of wanted) {
    if (!fs.existsSync(path.join(PACKAGES, id))) {
      errors.push('packages/' + id + ' does not exist');
      continue;
    }
    for (const error of checkPackage(id)) errors.push(error);
  }
  return { errors, checked: wanted };
}

// The diff gate, as a pure function of what changed and how each version moved,
// so the rule itself is testable without a repository. `bumps` is a list of
// { id, from, to } with `from` null for a package that did not exist at the base.
function versionChangeErrors(changedFiles, bumps) {
  const changed = new Set(changedFiles);
  const errors = [];
  for (const bump of bumps) {
    const changelog = 'packages/' + bump.id + '/CHANGELOG.md';
    if (bump.from === null) {
      if (!changed.has(changelog) && !fs.existsSync(path.join(ROOT, changelog))) {
        errors.push('packages/' + bump.id + ': new package has no CHANGELOG.md');
      }
      continue;
    }
    if (bump.from !== bump.to && !changed.has(changelog)) {
      errors.push(
        'packages/' + bump.id + ': version changed ' + bump.from + ' -> ' + bump.to +
          ' but ' + changelog + ' was not updated in the same change -- ' +
          'add the "## [' + bump.to + '] - YYYY-MM-DD" section (from [Unreleased]) in this PR'
      );
    }
  }
  return errors;
}

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

function versionAt(ref, file) {
  try {
    const parsed = JSON.parse(git(['show', ref + ':' + file]));
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

// Full structural check plus the diff gate against `baseRef`. Used by the PR
// job, where "the version moved and the changelog did not" is visible exactly
// once -- in the diff -- and invisible afterwards.
function checkChanged(baseRef) {
  const errors = [];
  for (const error of checkChangelog().errors) errors.push(error);

  let changedFiles;
  try {
    changedFiles = git(['diff', '--name-only', baseRef + '...HEAD']).split('\n').filter(Boolean);
  } catch (err) {
    errors.push('changelog check: cannot diff against "' + baseRef + '" (' + String(err.message).split('\n')[0] + ')');
    return { errors, checked: packageDirs() };
  }

  const bumps = [];
  for (const id of packageDirs()) {
    const current = versionAt('HEAD', 'packages/' + id + '/package.json');
    const previous = versionAt(baseRef, 'packages/' + id + '/package.json');
    if (current === null && previous === null) continue;
    bumps.push({ id, from: previous, to: current });
  }
  for (const error of versionChangeErrors(changedFiles, bumps)) errors.push(error);

  return { errors, checked: packageDirs() };
}

function main(argv) {
  let result;
  let mode = 'all packages';

  const changedAt = argv.indexOf('--changed');
  if (changedAt >= 0) {
    const baseRef = argv[changedAt + 1];
    if (!baseRef) {
      console.error('error: --changed needs a base ref, e.g. --changed origin/main');
      process.exit(2);
    }
    result = checkChanged(baseRef);
    mode = 'changed since ' + baseRef;
  } else {
    result = checkChangelog(argv);
    if (argv.length) mode = argv.join(', ');
  }

  for (const error of result.errors) console.error('error: ' + error);
  console.log(
    'changelog: ' + result.checked.length + ' package(s) checked (' + mode + '), ' + result.errors.length + ' problem(s)'
  );
  process.exit(result.errors.length > 0 ? 1 : 0);
}

module.exports = {
  checkChangelog,
  checkChanged,
  checkPackage,
  parseChangelog,
  parseSemver,
  compareSemver,
  versionChangeErrors,
};

if (require.main === module) main(process.argv.slice(2));
