#!/usr/bin/env bun
'use strict';

// Bundles each plugin's source into the single self-contained index.js the host
// loads.
//
//   bun run scripts/build.js                 # every package that has a plugin source
//   bun run scripts/build.js check-postgres  # one or more by directory name
//
// The host reads exactly one file per plugin, from a tarball that may contain no
// other paths, so a shared module is only usable if it is inlined at build time.
// The result is generated: index.js is not committed, and validate, the tests and
// npm publish all run against what this script writes.
//
// A package's source is plugin.ts, and TypeScript costs nothing here because the
// entry has to be bundled anyway. The check that pays for the language is
// `bun run check:types`, and it reads these same files.
//
// Bun.build options are load-bearing. `format: cjs` with a CommonJS entry emits
// the entry unwrapped at the top level, so `module.exports` survives and the
// validator's shape checks still apply. `target: browser` is what keeps the
// output free of Node shims; target `node` pulls in WeakMap and property
// descriptors, and target `bun` emits `require`, `__dirname` and `__filename`,
// all of which the plugin contract forbids. Minification is deliberately off:
// the artifact is what ships and what a reviewer has to be able to read.

const fs = require('node:fs');
const path = require('node:path');

const { stripCommentsAndStrings, FORBIDDEN_TOKENS } = require('@bangzi-dev/devkit/validate');

const ROOT = path.resolve(__dirname, '..');
const PACKAGES = path.join(ROOT, 'packages');

// Every package's entry is generated from plugin.ts. One language is the point: a
// reviewer, and `bun run check:types`, always know which file to read.
const SOURCE_FILES = ['plugin.ts'];
const ARTIFACT_FILE = 'index.js';
const RUNTIME_MODULE = '@bangzi-dev/plugin-runtime';

// The banner names the file it was generated from, which is the first thing a
// reader of a committed package needs to know.
function bannerFor(sourceFile) {
  return '// Generated from ' + sourceFile + ' by scripts/build.js. Do not edit.\n';
}

// host.net.connect caps a compiled entry at 4 MiB; a bundle that grows past it is
// refused at install, so fail the build long before that.
const MAX_ARTIFACT_BYTES = 4 << 20;
const MIN_ARTIFACT_BYTES = 400;

// Tokens bun may inject that the goja sandbox has no reason to support. They are
// not in the plugin contract's forbidden list, which is why they are checked here
// instead of by the validator.
const UNWANTED_SHIMS = ['__toCommonJS', '__esModule', 'new WeakMap', 'Object.defineProperty', '??='];

// Builds one source file into bundle text, without touching disk.
async function bundle(sourcePath) {
  const result = await Bun.build({
    entrypoints: [sourcePath],
    format: 'cjs',
    target: 'browser',
    write: false,
  });
  if (!result.success) {
    const detail = result.logs.map((log) => `${log.level}: ${log.message ?? log.msg ?? JSON.stringify(log)}`).join('\n');
    throw new Error(`bun build failed for ${sourcePath}\n${detail}`);
  }
  if (result.outputs.length !== 1) {
    throw new Error(`expected one output for ${sourcePath}, got ${result.outputs.length}`);
  }
  return result.outputs[0].text();
}

// The artifact has to satisfy the same contract a source author writes against,
// plus prove that nothing is left to resolve at load time. The host injects
// `require` as a stub that throws, so a leftover import only surfaces when a user
// installs.
function auditBundle(text, source) {
  const problems = [];
  const stripped = stripCommentsAndStrings(text);

  for (const token of FORBIDDEN_TOKENS) {
    if (new RegExp(`\\b${token}\\b`).test(stripped)) problems.push(`forbidden token "${token}"`);
  }
  if (!/module\.exports/.test(stripped)) problems.push('missing module.exports');
  // \b matches `require(` but not the require_<name> helpers bun generates.
  if (/\brequire\s*\(/.test(stripped)) problems.push('unresolved require() call — the bundle is not self-contained');
  for (const shim of UNWANTED_SHIMS) {
    if (stripped.includes(shim)) problems.push(`bun injected an unexpected shim (${shim})`);
  }
  // Proof that the shared runtime really was inlined rather than dropped, for the
  // packages that ask for it. A notifier that never requires it has nothing to
  // inline, and the byte floor below is what catches that mistake instead.
  if (source && source.includes(RUNTIME_MODULE)) {
    for (const helper of ['function createReader', 'function parseTarget']) {
      if (!text.includes(helper)) problems.push(`shared runtime helper missing from bundle (${helper})`);
    }
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_ARTIFACT_BYTES) problems.push(`bundle is ${bytes} bytes, over the ${MAX_ARTIFACT_BYTES} byte entry limit`);
  if (bytes < MIN_ARTIFACT_BYTES) problems.push(`bundle is only ${bytes} bytes; the runtime was probably not inlined`);

  return problems;
}

// Every code package is source-backed now; the directories without a plugin source
// are the themes, which ship assets and have no entry to generate.
function sourceFileFor(dir) {
  return SOURCE_FILES.find((name) => fs.existsSync(path.join(dir, name))) || null;
}

async function buildPackage(dir) {
  const sourceFile = sourceFileFor(dir);
  if (!sourceFile) {
    throw new Error(`${path.basename(dir)}: no ${SOURCE_FILES.join(' or ')} to build from`);
  }
  const sourcePath = path.join(dir, sourceFile);
  const artifactPath = path.join(dir, ARTIFACT_FILE);
  const source = fs.readFileSync(sourcePath, 'utf8');
  const text = await bundle(sourcePath);
  const problems = auditBundle(text, source);
  if (problems.length) {
    throw new Error(`${path.basename(dir)}: generated bundle is not loadable:\n  - ${problems.join('\n  - ')}`);
  }
  const contents = bannerFor(sourceFile) + text;
  const previous = fs.existsSync(artifactPath) ? fs.readFileSync(artifactPath, 'utf8') : null;
  if (previous !== contents) fs.writeFileSync(artifactPath, contents, 'utf8');
  return {
    id: path.basename(dir),
    source: sourceFile,
    bytes: Buffer.byteLength(contents, 'utf8'),
    changed: previous !== contents,
    text: contents,
  };
}

function sourceBackedPackages() {
  if (!fs.existsSync(PACKAGES)) return [];
  return fs
    .readdirSync(PACKAGES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && sourceFileFor(path.join(PACKAGES, entry.name)))
    .map((entry) => entry.name)
    .sort();
}

async function main(argv) {
  const ids = argv.length ? argv : sourceBackedPackages();
  if (!ids.length) {
    console.log(`build: no ${SOURCE_FILES.join('/')} sources under ${path.relative(ROOT, PACKAGES)}`);
    return 0;
  }
  for (const id of ids) {
    const dir = path.join(PACKAGES, id);
    if (!fs.existsSync(dir)) {
      console.error(`build: no such package directory: packages/${id}`);
      return 1;
    }
    const result = await buildPackage(dir);
    console.log(`build: packages/${result.id}/${ARTIFACT_FILE} ${result.bytes} bytes${result.changed ? '' : ' (unchanged)'}`);
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(String((error && error.message) || error));
      process.exit(1);
    },
  );
}

module.exports = {
  bundle,
  auditBundle,
  buildPackage,
  sourceBackedPackages,
  sourceFileFor,
  bannerFor,
  SOURCE_FILES,
  ARTIFACT_FILE,
};
