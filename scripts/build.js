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
// npm publish all run against what this script writes. manifest.json is generated
// the same way, from the plugin.json declaration in the package's own directory
// (see manifestFor below), so no fact is hand-written in two places.
//
// A package's source is plugin.ts, and TypeScript costs nothing here because the
// entry has to be bundled anyway. The check that pays for the language is
// `bun run check:types`, and it reads these same files.
//
// Bun.build options are load-bearing. `format: cjs` with a CommonJS entry emits
// the entry unwrapped at the top level, so `module.exports` survives and the
// validator's shape checks still apply. `target: browser` is what keeps the output
// free of interop machinery: target `node` reaches for WeakMap and property
// descriptors, and target `bun` emits `require`, `__dirname` and `__filename`. Only
// that last one is fatal — the host's `require` is a stub that throws, while goja
// executes the interop helpers without complaint, so UNWANTED_SHIMS describes the
// source rather than a sandbox limit. Minification stays off: a crash then names the
// line it died on (`at check (<eval>:680:24)`, not `at Ee (<eval>:3:8838)`), which
// is the only locator available to a host that loads one file and has no source map
// to fetch, and the artifact a reviewer reads is the one that ships.

const fs = require('node:fs');
const path = require('node:path');

const { stripCommentsAndStrings, FORBIDDEN_TOKENS } = require('@bangzi-dev/devkit/validate');

const ROOT = path.resolve(__dirname, '..');
const PACKAGES = path.join(ROOT, 'packages');

// Every package's entry is generated from plugin.ts. One language is the point: a
// reviewer, and `bun run check:types`, always know which file to read.
const SOURCE_FILES = ['plugin.ts'];
const ARTIFACT_FILE = 'index.js';
const MANIFEST_FILE = 'manifest.json';
const DECLARATION_FILE = 'plugin.json';

// The banner names the file it was generated from, which is the first thing a
// reader of a committed package needs to know.
function bannerFor(sourceFile) {
  return '// Generated from ' + sourceFile + ' by scripts/build.js. Do not edit.\n';
}

// host.net.connect caps a compiled entry at 4 MiB; a bundle that grows past it is
// refused at install, so fail the build long before that.
const MAX_ARTIFACT_BYTES = 4 << 20;
const MIN_ARTIFACT_BYTES = 400;

// Interop machinery bun emits when a source is not CommonJS-shaped. goja runs it, so
// this is not a load failure — it is the sign that a required module got re-exported
// through getters instead of inlined as code, which is only a trap until someone
// touches it dynamically. Checked here and not by the validator because it is about
// how the entry was built, not about what a plugin may call.
const UNWANTED_SHIMS = ['__toCommonJS', '__esModule', 'new WeakMap', 'Object.defineProperty', '??='];

// manifest.json is the host's runtime contract — the file an installed plugin is
// read from, permissions and all — so it stays a real file in the tarball. What
// changed is who writes it: the package's plugin.json is the one declaration its
// author maintains for the host, kept out of package.json so the npm file stays
// lean and a permissions change shows up in review as its own diff instead of
// hiding ninety lines into publish metadata. The fields npm already owns
// (version, author, homepage) are read from package.json; everything host-only
// (id, kind, hostApiVersion, permissions, configSchema, i18n, icon, entry,
// timeoutMs) and the readable name live in plugin.json, because an npm name is a
// package identifier, not a user-facing label. Description is the one field with
// two audiences: package.json's is npm's storefront sentence, plugin.json's is
// the longer text the host and the registry show, so the declaration carries it
// only when it differs.
//
// A package with no plugin.json fails the build rather than shipping whatever
// manifest happens to be lying around: a stale generated file looking current is
// exactly the drift this removes. JSON carries no banner comment, so a generated
// manifest is indistinguishable from a written one — which is fine, because after
// generation they are the same contract, and .gitignore keeps the generated copy
// out of the tree exactly like the bundle. The declaration itself never ships:
// package.json `files` omits plugin.json (check-pack audits that), mirroring how
// plugin.ts stays out of the tarball while its bundle goes in.
// The declaration's keys are closed: a typo'd host field must fail the build
// here rather than be silently dropped from the generated manifest (the host
// would then run the plugin with less permission than its author declared, or
// none at all). The manifest contract already refuses unknown keys the same way.
const DECLARATION_FIELDS = new Set([
  'id',
  'name',
  'kind',
  'hostApiVersion',
  'description',
  'entry',
  'permissions',
  'configSchema',
  'i18n',
  'timeoutMs',
  'icon',
]);

function declarationFor(dir) {
  const declPath = path.join(dir, DECLARATION_FILE);
  if (!fs.existsSync(declPath)) {
    throw new Error(
      `${path.basename(dir)}: no ${DECLARATION_FILE} declaration to generate ${MANIFEST_FILE} from`,
    );
  }
  const decl = JSON.parse(fs.readFileSync(declPath, 'utf8'));
  const unknown = Object.keys(decl).filter((key) => !DECLARATION_FIELDS.has(key));
  if (unknown.length) {
    throw new Error(
      `${path.basename(dir)}: ${DECLARATION_FILE} declares unknown field(s) ${unknown.join(', ')} — the manifest is generated from exactly: ${[...DECLARATION_FIELDS].join(', ')}`,
    );
  }
  return decl;
}

function manifestFor(dir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const decl = declarationFor(dir);
  return {
    id: decl.id,
    name: decl.name,
    version: pkg.version,
    hostApiVersion: decl.hostApiVersion,
    kind: decl.kind,
    description: decl.description ?? pkg.description,
    ...(decl.i18n ? { i18n: decl.i18n } : {}),
    author: pkg.author,
    homepage: pkg.homepage,
    ...(decl.entry ? { entry: decl.entry } : {}),
    ...(decl.permissions ? { permissions: decl.permissions } : {}),
    ...(decl.configSchema ? { configSchema: decl.configSchema } : {}),
    ...(decl.timeoutMs ? { timeoutMs: decl.timeoutMs } : {}),
    ...(decl.icon ? { icon: decl.icon } : {}),
  };
}

function generateManifest(dir) {
  const manifestPath = path.join(dir, MANIFEST_FILE);
  const contents = JSON.stringify(manifestFor(dir), null, 2) + '\n';
  const previous = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : null;
  if (previous !== contents) fs.writeFileSync(manifestPath, contents, 'utf8');
  return {
    id: path.basename(dir),
    bytes: Buffer.byteLength(contents, 'utf8'),
    changed: previous !== contents,
  };
}

// Every directory with a package.json gets a manifest, themes included: they have
// no entry to bundle, but their declarations generate exactly like a code package's.
function packageIds() {
  if (!fs.existsSync(PACKAGES)) return [];
  return fs
    .readdirSync(PACKAGES, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && fs.existsSync(path.join(PACKAGES, entry.name, 'package.json')),
    )
    .map((entry) => entry.name)
    .sort();
}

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
function auditBundle(text) {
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
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_ARTIFACT_BYTES) problems.push(`bundle is ${bytes} bytes, over the ${MAX_ARTIFACT_BYTES} byte entry limit`);
  if (bytes < MIN_ARTIFACT_BYTES) problems.push(`bundle is only ${bytes} bytes; the entry did not survive the bundle`);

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
  const text = await bundle(sourcePath);
  const problems = auditBundle(text);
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
  const ids = argv.length ? argv : packageIds();
  if (!ids.length) {
    console.log(`build: no packages under ${path.relative(ROOT, PACKAGES)}`);
    return 0;
  }
  for (const id of ids) {
    const dir = path.join(PACKAGES, id);
    if (!fs.existsSync(dir)) {
      console.error(`build: no such package directory: packages/${id}`);
      return 1;
    }
    const manifest = generateManifest(dir);
    console.log(
      `build: packages/${manifest.id}/${MANIFEST_FILE} ${manifest.bytes} bytes${manifest.changed ? '' : ' (unchanged)'}`,
    );
    if (!sourceFileFor(dir)) continue;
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
  generateManifest,
  manifestFor,
  declarationFor,
  DECLARATION_FIELDS,
  packageIds,
  sourceBackedPackages,
  sourceFileFor,
  bannerFor,
  SOURCE_FILES,
  ARTIFACT_FILE,
  MANIFEST_FILE,
  DECLARATION_FILE,
};
