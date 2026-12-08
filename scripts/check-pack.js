#!/usr/bin/env node
'use strict';

// Checks the tarball each package would publish against the file list the host
// accepts when it unpacks one.
//
//   bun run scripts/check-pack.js            # every package
//   bun run scripts/check-pack.js telegram   # one or more by directory name
//
// The host refuses an install over a file it does not recognise, so a package that
// validates on disk can still be uninstallable. This matters most for the
// generated plugins: their entry is gitignored, their source must not ship, and
// npm's packing rules are what decide both.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PACKAGES = path.join(__dirname, '..', 'packages');

// market.allowedFiles plus the logo convention in unpack.go.
const ALLOWED_FILES = new Set(['package.json', 'manifest.json', 'index.js', 'README.md', 'theme.css', 'status.html']);
const ALLOWED_PATTERNS = [/^logo\.(svg|png|webp|jpg|jpeg|gif)$/, /^assets\//, /^templates\//];
// Without index.js a notifier or check loads nothing; a theme needs its files.
const REQUIRED_FILES = new Set(['package.json', 'manifest.json']);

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
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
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
