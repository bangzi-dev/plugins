#!/usr/bin/env node
'use strict';

// Checks the tarball each package would publish against the file list the host
// accepts when it unpacks one.
//
//   bun run scripts/check-pack.js            # every package and workspace member
//   bun run scripts/check-pack.js notifier-telegram   # one or more by directory name
//
// The host refuses an install over a file it does not recognise, so a package that
// validates on disk can still be uninstallable. This matters most for the
// generated plugins: their entry is gitignored, their source must not ship, and
// npm's packing rules are what decide both.
//
// `devkit` is published as well, but the host never unpacks it — running the
// plugin list through the host whitelist would reject the devkit's own files. It
// gets the rule that still applies to it: a tarball may not carry anything the
// package did not declare, and a `bin` has to be inside the tarball it points at.
// The private members are checked for being private, which is the only thing that
// keeps `@bangzi-dev/plugin-runtime` out of the registry.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PACKAGES = path.join(ROOT, 'packages');

// market.allowedFiles plus the icon/logo conventions in unpack.go.
const ALLOWED_FILES = new Set(['package.json', 'manifest.json', 'index.js', 'README.md', 'theme.css', 'status.html']);
const ALLOWED_PATTERNS = [/^icon\.(svg|png|webp|jpg|jpeg|gif)$/, /^logo\.(svg|png|webp|jpg|jpeg|gif)$/, /^assets\//, /^templates\//];
// Without index.js a notifier or check loads nothing; a theme needs its files.
const REQUIRED_FILES = new Set(['package.json', 'manifest.json']);

// npm adds these names to a tarball whatever `files` says, so a package cannot
// keep them out and must not be failed for shipping them.
const FORCED_NAMES = /^(package\.json|LICENSE|LICENCE|COPYING|README|CHANGELOG)(\.|$)/i;

// What a tooling package has no business holding. `packed ⊆ declared` alone would
// not catch these: a file becomes publishable the moment someone writes it into
// `files`, so the rule that has teeth is about what the names are. An entry source,
// a host manifest, or a workspace directory appearing in devkit's tarball means
// repository internals are going out to the registry.
const TOOLING_FORBIDDEN = [
  { pattern: /(^|\/)plugin\.(ts|js)$/, why: 'a plugin source' },
  { pattern: /(^|\/)manifest\.json$/, why: 'a host plugin manifest' },
  { pattern: /(^|\/)[^/]+\.test\.js$/, why: 'a test file' },
  { pattern: /^(packages|runtime|scripts|tests)\//, why: 'a workspace directory' },
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function allowed(name) {
  if (ALLOWED_FILES.has(name)) return true;
  for (const pattern of ALLOWED_PATTERNS) if (pattern.test(name)) return true;
  return false;
}

function packList(dir) {
  const stdout = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: dir,
    encoding: 'utf8',
  });
  const [report] = JSON.parse(stdout);
  if (!report || !Array.isArray(report.files)) throw new Error('npm pack --json gave no file list');
  return report.files.map((file) => file.path);
}

// The workspace members that are not plugins. `files` is an allowlist for them too,
// so the one leak a tooling package has is a file added to the directory and
// declared without anyone looking at what that puts on the registry.
function toolingProblems() {
  const problems = [];
  const root = readJson(path.join(ROOT, 'package.json'));

  if (!root.private) problems.push('the workspace root would publish, so it has to declare "private": true');

  for (const entry of root.workspaces || []) {
    if (entry.includes('*') && entry !== 'packages/*') {
      problems.push(`workspace glob "${entry}" is not covered by this check`);
    }
  }

  for (const member of root.workspaces || []) {
    if (member.includes('*')) continue;
    const dir = path.join(ROOT, member);
    if (!fs.existsSync(dir)) {
      problems.push(`${member}: listed in workspaces but not on disk`);
      continue;
    }
    const pkg = readJson(path.join(dir, 'package.json'));
    if (pkg.private) {
      console.log(`pack: ${member} is private and cannot publish (${pkg.name})`);
      continue;
    }

    const files = packList(dir);
    const declared = new Set(pkg.files || []);
    if (!pkg.files) problems.push(`${member}: a published package needs a files allowlist`);
    for (const file of files) {
      const forbidden = TOOLING_FORBIDDEN.find((rule) => rule.pattern.test(file));
      if (forbidden) {
        problems.push(`${member}: "${file}" would ship — ${forbidden.why} does not belong in a tooling package`);
      } else if (!declared.has(file) && !FORCED_NAMES.test(file)) {
        problems.push(`${member}: "${file}" would ship but package.json files does not declare it`);
      }
    }
    // `bunx bangzi-plugin-validate` is how every CI job and README runs the
    // validator, and it only works if the file `bin` names is in the tarball.
    for (const [command, target] of Object.entries(pkg.bin || {})) {
      const entry = (typeof target === 'string' ? target : target && target.default || '').replace(/^\.\//, '');
      if (!files.includes(entry)) problems.push(`${member}: bin "${command}" points at ${entry || '(nothing)'}, which is not in the tarball`);
    }
    console.log(`pack: ${member} ${files.length} files (${files.join(', ')})`);
  }

  return problems;
}

function main(argv) {
  const ids = argv.length
    ? argv
    : fs
        .readdirSync(PACKAGES, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);

  const problems = [];
  for (const id of ids) {
    const dir = path.join(PACKAGES, id);
    const manifest = readJson(path.join(dir, 'manifest.json'));
    const files = packList(dir);

    for (const file of files) {
      if (!allowed(file)) problems.push(`packages/${id}: "${file}" would ship but the host rejects it at unpack`);
    }
    for (const required of REQUIRED_FILES) {
      if (!files.includes(required)) problems.push(`packages/${id}: ${required} is missing from the tarball`);
    }
    if (manifest.kind !== 'theme' && !files.includes('index.js')) {
      problems.push(`packages/${id}: index.js is missing from the tarball, so nothing would load`);
    }
    if (!files.includes('README.md')) problems.push(`packages/${id}: README.md is missing from the tarball`);

    console.log(`pack: packages/${id} ${files.length} files (${files.join(', ')})`);
  }

  // A publish run names one plugin; the tooling members are theirs to check only
  // when the whole repository is.
  if (!argv.length) problems.push(...toolingProblems());

  if (problems.length) {
    console.error('\npack check failed:');
    for (const problem of problems) console.error('  - ' + problem);
    return 1;
  }
  console.log(`pack: ${ids.length} package(s) would install cleanly`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { allowed, packList };
