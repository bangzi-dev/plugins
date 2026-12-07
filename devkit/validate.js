#!/usr/bin/env node
'use strict';

// Validates a plugin directory against the Bangzi plugin contract.
//
// Usage:
//   node devkit/validate.js --all          # every package under packages/
//   node devkit/validate.js packages/<id>  # one or more explicit directories
//
// The checks mirror what the host enforces at install time, plus the rules the
// host cannot check on its own (zero runtime dependencies, the `files`
// whitelist, forbidden Node APIs and network whitelist coverage).

const fs = require('node:fs');
const path = require('node:path');

const HOST_API_VERSION = '1.0.0';
const KINDS = ['notifier', 'check', 'theme'];
const PLUGIN_FILES = ['package.json', 'manifest.json', 'index.js', 'README.md'];
const THEME_FILE_PATTERNS = [
  /^package\.json$/,
  /^manifest\.json$/,
  /^README\.md$/,
  /^theme\.css$/,
  /^logo\.(svg|png|jpg|jpeg|webp)$/,
  /^templates\/[A-Za-z0-9._/-]+$/,
];
// Nothing below exists inside goja; a plugin that touches one of these simply
// throws at runtime, so it is far cheaper to catch it here.
const FORBIDDEN_TOKENS = [
  'require',
  'process',
  'Buffer',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'async',
  'await',
  'import',
  'export',
  'globalThis',
  'console',
  '__dirname',
  '__filename',
];

function parseSemver(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(String(value));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function satisfiesOne(version, part) {
  if (part === '' || part === '*' || part === 'x' || part === 'latest') return true;
  let m;
  if ((m = /^>=(.+)$/.exec(part))) return compareSemver(version, parseSemver(m[1])) >= 0;
  if ((m = /^>(.+)$/.exec(part))) return compareSemver(version, parseSemver(m[1])) > 0;
  if ((m = /^<=(.+)$/.exec(part))) return compareSemver(version, parseSemver(m[1])) <= 0;
  if ((m = /^<(.+)$/.exec(part))) return compareSemver(version, parseSemver(m[1])) < 0;
  if ((m = /^\^(.+)$/.exec(part))) {
    const base = parseSemver(m[1]);
    if (!base || compareSemver(version, base) < 0) return false;
    if (base[0] > 0) return version[0] === base[0];
    if (base[1] > 0) return version[0] === 0 && version[1] === base[1];
    return compareSemver(version, base) === 0;
  }
  if ((m = /^~(.+)$/.exec(part))) {
    const base = parseSemver(m[1]);
    if (!base || compareSemver(version, base) < 0) return false;
    return version[0] === base[0] && version[1] === base[1];
  }
  if ((m = /^(\d+)\.x(?:\.x)?$/.exec(part))) return version[0] === Number(m[1]);
  if ((m = /^(\d+)\.(\d+)\.x$/.exec(part))) return version[0] === Number(m[1]) && version[1] === Number(m[2]);
  const exact = parseSemver(part);
  return exact ? compareSemver(version, exact) === 0 : false;
}

function satisfies(version, range) {
  const v = parseSemver(version);
  if (!v) return false;
  const parts = String(range).trim().split(/\s+/);
  return parts.every((part) => satisfiesOne(v, part));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function stripCommentsAndStrings(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

function extractHosts(source) {
  const hosts = new Set();
  let m;
  const urlRe = /\bhttps?:\/\/([A-Za-z0-9._*-]+)/g;
  while ((m = urlRe.exec(source))) hosts.add(m[1].toLowerCase());
  // Hostname-looking literals (default servers, allowlists) count as references too.
  const literalRe = /['"`]((?:\*\.)?(?:[a-z0-9-]+\.)+[a-z]{2,})['"`]/g;
  while ((m = literalRe.exec(source))) hosts.add(m[1].toLowerCase());
  return Array.from(hosts);
}

function buildsHostDynamically(source) {
  return /https?:\/\/(?:\$\{|['"`]\s*\+)/.test(source) || /\bnew URL\(/.test(source);
}

function declaresHostAllowlist(source) {
  return /\[\s*(?:['"`](?:\*\.)?(?:[a-z0-9-]+\.)+[a-z]{2,}['"`]\s*,?\s*)+\]/.test(source);
}

function coversEntry(entry, hostname) {
  const pattern = String(entry).toLowerCase();
  if (pattern === hostname) return true;
  if (pattern.charAt(0) === '*' && pattern.charAt(1) === '.') {
    const suffix = pattern.slice(1);
    return hostname.length > suffix.length && hostname.endsWith(suffix);
  }
  return false;
}

function validateThemeFiles(files, report) {
  for (const file of files) {
    if (!THEME_FILE_PATTERNS.some((re) => re.test(file))) {
      report.errors.push('package.json files: "' + file + '" is not an allowed theme asset');
    }
  }
  if (files.indexOf('theme.css') < 0) report.errors.push('package.json files must list theme.css');
}

function validatePluginFiles(files, report) {
  const expected = PLUGIN_FILES.slice().sort();
  const actual = files.slice().sort();
  if (expected.join('|') !== actual.join('|')) {
    report.errors.push('package.json files must be exactly ' + expected.join(', ') + ' (got ' + actual.join(', ') + ')');
  }
}

function validateNetwork(manifest, source, report) {
  const network = (manifest.permissions && manifest.permissions.network) || [];
  const hasWildcard = network.some((entry) => String(entry).charAt(0) === '*');

  for (const hostname of extractHosts(source)) {
    if (!network.some((entry) => coversEntry(entry, hostname))) {
      report.errors.push('permissions.network does not cover host "' + hostname + '" referenced by the entry file');
    }
  }

  if (buildsHostDynamically(source) && !hasWildcard && !declaresHostAllowlist(source)) {
    report.errors.push(
      'the entry file builds a request host at runtime: declare a wildcard in permissions.network or guard it with an explicit host allowlist array'
    );
  }
}

function validateEntry(dir, manifest, report) {
  const entry = manifest.entry;
  if (entry !== 'index.js') report.errors.push('manifest entry must be "index.js"');

  const entryPath = path.join(dir, entry);
  if (!fs.existsSync(entryPath)) {
    report.errors.push('entry file ' + entry + ' is missing');
    return;
  }

  const source = fs.readFileSync(entryPath, 'utf8');
  const stripped = stripCommentsAndStrings(source);
  for (const token of FORBIDDEN_TOKENS) {
    if (new RegExp('\\b' + token + '\\b').test(stripped)) {
      report.errors.push('entry file uses "' + token + '", which does not exist in the goja sandbox');
    }
  }

  try {
    // Compiling mirrors the host's load step; a syntax error must fail loudly here.
    new Function('module', 'exports', 'host', source);
  } catch (err) {
    report.errors.push('entry file does not compile: ' + err.message);
    return;
  }

  if (!/module\.exports/.test(stripped)) {
    report.errors.push('entry file must assign module.exports');
  }

  if (manifest.kind === 'notifier' && !/\bnotify\b/.test(stripped)) {
    report.errors.push('notifier entry file must export notify()');
  }
  if (manifest.kind === 'check' && !/\bcheck\b/.test(stripped)) {
    report.errors.push('check entry file must export check()');
  }

  validateNetwork(manifest, source, report);
}

function validateManifestShape(manifest, report) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    report.errors.push('manifest.json must be a JSON object');
    return false;
  }

  const required = ['id', 'name', 'version', 'hostApiVersion', 'kind', 'description'];
  for (const field of required) {
    if (typeof manifest[field] !== 'string' || manifest[field] === '') {
      report.errors.push('manifest.' + field + ' must be a non-empty string');
    }
  }
  if (typeof manifest.id === 'string' && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.id)) {
    report.errors.push('manifest.id must be lowercase letters, digits and dashes');
  }
  if (typeof manifest.version === 'string' && !parseSemver(manifest.version)) {
    report.errors.push('manifest.version "' + manifest.version + '" is not a semantic version');
  }
  if (KINDS.indexOf(manifest.kind) < 0) {
    report.errors.push('manifest.kind must be one of ' + KINDS.join(', '));
  }
  if (typeof manifest.hostApiVersion === 'string' && !satisfies(HOST_API_VERSION, manifest.hostApiVersion)) {
    report.errors.push('manifest.hostApiVersion "' + manifest.hostApiVersion + '" does not accept host API ' + HOST_API_VERSION);
  }
  if (manifest.timeoutMs !== undefined) {
    if (typeof manifest.timeoutMs !== 'number' || manifest.timeoutMs <= 0 || manifest.timeoutMs > 30000) {
      report.errors.push('manifest.timeoutMs must be a number between 1 and 30000');
    }
  }
  return true;
}

function validateDir(dir) {
  const report = { dir, errors: [], warnings: [] };
  const pkgPath = path.join(dir, 'package.json');
  const manifestPath = path.join(dir, 'manifest.json');
  const readmePath = path.join(dir, 'README.md');

  if (!fs.existsSync(pkgPath)) {
    report.errors.push('package.json is missing');
    return report;
  }
  if (!fs.existsSync(manifestPath)) {
    report.errors.push('manifest.json is missing');
    return report;
  }

  let pkg;
  let manifest;
  try {
    pkg = readJson(pkgPath);
  } catch (err) {
    report.errors.push('package.json is not valid JSON: ' + err.message);
    return report;
  }
  try {
    manifest = readJson(manifestPath);
  } catch (err) {
    report.errors.push('manifest.json is not valid JSON: ' + err.message);
    return report;
  }

  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    if (pkg[field] && Object.keys(pkg[field]).length > 0) {
      report.errors.push('package.json ' + field + ' must be empty (plugins ship zero runtime dependencies)');
    }
  }
  if (!Array.isArray(pkg.files)) {
    report.errors.push('package.json files must be an array');
  }

  if (!validateManifestShape(manifest, report)) return report;

  if (pkg.version !== manifest.version) {
    report.errors.push('package.json version "' + pkg.version + '" must equal manifest version "' + manifest.version + '"');
  }
  if (typeof pkg.name !== 'string' || pkg.name === '') {
    report.errors.push('package.json name must be a non-empty string');
  } else if (pkg.name.indexOf('@bangzi-dev/plugin-') === 0 && pkg.name.slice('@bangzi-dev/plugin-'.length) !== manifest.id) {
    report.errors.push('package.json name "' + pkg.name + '" must be @bangzi-dev/plugin-' + manifest.id);
  }

  if (!fs.existsSync(readmePath) || fs.readFileSync(readmePath, 'utf8').trim() === '') {
    report.errors.push('README.md is missing or empty');
  }

  const kind = manifest.kind;
  if (kind === 'theme') {
    if (manifest.entry !== undefined) report.errors.push('a theme manifest must not declare entry');
    if (manifest.configSchema !== undefined) report.errors.push('a theme manifest must not declare configSchema');
    if (manifest.permissions !== undefined) report.errors.push('a theme manifest must not declare permissions');
    if (Array.isArray(pkg.files)) validateThemeFiles(pkg.files, report);
    if (!fs.existsSync(path.join(dir, 'theme.css'))) report.errors.push('theme.css is missing');
    return report;
  }

  if (manifest.entry === undefined) report.errors.push('manifest.entry is required');
  const network = manifest.permissions && manifest.permissions.network;
  if (!Array.isArray(network)) {
    report.errors.push('manifest.permissions.network must be an array');
  } else {
    // A check plugin dials the target the operator configured, so an empty
    // whitelist is correct there; a notifier must declare what it calls.
    if (kind === 'notifier' && network.length === 0) {
      report.errors.push('manifest.permissions.network must not be empty for a notifier');
    }
    for (const entry of network) {
      if (typeof entry !== 'string' || entry === '' || entry.indexOf('/') >= 0 || entry.indexOf(':') >= 0) {
        report.errors.push('permissions.network entry "' + entry + '" must be a bare hostname or *.domain');
      }
      if (entry === '*') report.errors.push('permissions.network must not be the bare wildcard "*"');
    }
  }
  if (!manifest.configSchema || manifest.configSchema.type !== 'object' || !manifest.configSchema.properties) {
    report.errors.push('manifest.configSchema must be a JSON Schema object with properties');
  }

  if (Array.isArray(pkg.files)) validatePluginFiles(pkg.files, report);
  if (manifest.entry) validateEntry(dir, manifest, report);

  return report;
}

function pluginDirs(root) {
  const packagesDir = path.join(root, 'packages');
  if (!fs.existsSync(packagesDir)) return [];
  return fs
    .readdirSync(packagesDir)
    .map((name) => path.join(packagesDir, name))
    .filter((dir) => fs.statSync(dir).isDirectory())
    .sort();
}

function main(argv) {
  const root = path.resolve(__dirname, '..');
  let dirs = [];
  if (argv.indexOf('--all') >= 0) {
    dirs = pluginDirs(root);
    if (dirs.length === 0) {
      console.error('no packages found under ' + path.join(root, 'packages'));
      process.exit(1);
    }
  } else {
    dirs = argv.filter((arg) => arg.charAt(0) !== '-').map((arg) => path.resolve(process.cwd(), arg));
    if (dirs.length === 0) {
      console.error('usage: validate.js --all | validate.js <plugin-dir>...');
      process.exit(1);
    }
  }

  let failed = 0;
  for (const dir of dirs) {
    const report = validateDir(dir);
    const label = path.relative(root, dir) || dir;
    if (report.errors.length === 0) {
      console.log('ok    ' + label + (report.warnings.length ? ' (' + report.warnings.length + ' warning(s))' : ''));
    } else {
      failed++;
      console.log('FAIL  ' + label);
    }
    for (const error of report.errors) console.log('        error: ' + error);
    for (const warning of report.warnings) console.log('        warning: ' + warning);
  }

  console.log(dirs.length + ' package(s) checked, ' + failed + ' failed');
  process.exit(failed > 0 ? 1 : 0);
}

module.exports = { validateDir, satisfies, coversEntry, extractHosts };

if (require.main === module) main(process.argv.slice(2));
