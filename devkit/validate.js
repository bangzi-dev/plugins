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

const { validateI18n, validateEnumLabels } = require('./i18n');

const HOST_API_VERSION = '1.3.0';
const KINDS = ['notifier', 'check', 'theme'];
// Official ids carry their kind as a prefix, so the three kinds read the
// same way in a directory listing, a registry, an npm scope listing and a
// publish tag: notifier-<brand>, check-<target>, theme-<style>. Before
// this rule was enforced, notifiers used bare brand names while checks
// and themes carried their kind, which read as three naming schemes.
const KIND_PREFIXES = { notifier: 'notifier-', check: 'check-', theme: 'theme-' };
const REQUIRED_PLUGIN_FILES = ['package.json', 'manifest.json', 'index.js', 'README.md'];
// The host serves manifest.icon, or a root icon.<ext> (legacy root logo.<ext>) when
// the manifest stays silent, so those are the only extra paths an icon may occupy.
// The list matches manifest.LogoExtensions in the host: a file that installs can
// also be served.
const ICON_EXTENSIONS = ['svg', 'png', 'webp', 'jpg', 'jpeg', 'gif'];
const ICON_PATH = /^[A-Za-z0-9._@/-]+$/;
const THEME_FILE_PATTERNS = [
  /^package\.json$/,
  /^manifest\.json$/,
  /^README\.md$/,
  /^theme\.css$/,
  /^icon\.(svg|png|jpg|jpeg|webp|gif)$/,
  /^logo\.(svg|png|jpg|jpeg|webp|gif)$/,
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

function extensionOf(file) {
  const m = /\.([A-Za-z0-9]+)$/.exec(file);
  return m ? m[1].toLowerCase() : '';
}

function isRootLogo(file) {
  return /^(icon|logo)\.[A-Za-z0-9]+$/.test(file) && ICON_EXTENSIONS.indexOf(extensionOf(file)) >= 0;
}

// Mirrors manifest.ValidateIconPath in the host. An icon becomes a URL path and a
// filesystem read, so the rules that keep it inside the package are worth catching
// here rather than at install time.
function iconPathProblem(icon) {
  if (typeof icon !== 'string' || icon === '') return 'must be a non-empty string';
  if (icon.indexOf('\\') >= 0) return 'must not contain a backslash';
  if (icon.indexOf('://') >= 0) return 'must be a file path, not a URL';
  if (icon.charAt(0) === '/') return 'must be relative to the package root, not absolute';
  // A path normalize would rewrite is refused rather than fixed, so the declared
  // name and the shipped file cannot quietly drift apart.
  if (path.posix.normalize(icon) !== icon) return 'must be a clean relative path such as icon.svg or assets/icon.png';
  if (icon === '..' || icon.indexOf('../') === 0) return 'must stay inside the package directory';
  if (!ICON_PATH.test(icon)) return 'must only contain letters, digits, dots, dashes, underscores, @ and slashes';
  if (ICON_EXTENSIONS.indexOf(extensionOf(icon)) < 0) return 'must end in one of ' + ICON_EXTENSIONS.join(', ');
  return null;
}

// The console crops an icon into a square tile, so a wide box or a mark that
// bleeds to its edge gets a different optical size than its neighbours.
// Simple Icons ship a tight 24x24 box: widen the viewBox around the artwork
// rather than scaling the path.
function svgIconProblem(svgText) {
  const box = (svgText.match(/viewBox="([^"]+)"/) || [])[1];
  if (!box) return ' must declare a viewBox';
  const parts = box.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => !isFinite(n))) return ' has a malformed viewBox';
  if (parts[2] !== parts[3]) return ' must use a square viewBox, with the mark near 76% of it';
  return null;
}

// Only an SVG can be inspected without a renderer, and the root icon.svg
// convention means the icon is often there even when the manifest stays silent.
function validateIconGeometry(dir, manifest, report) {
  let declared = typeof manifest.icon === 'string' && manifest.icon !== '' ? manifest.icon : null;
  if (!declared) {
    for (const ext of ICON_EXTENSIONS) {
      if (fs.existsSync(path.join(dir, 'icon.' + ext))) { declared = 'icon.' + ext; break; }
      if (fs.existsSync(path.join(dir, 'logo.' + ext))) { declared = 'logo.' + ext; break; }
    }
    if (!declared) return;
  }
  if (extensionOf(declared) !== 'svg') return;
  const file = path.join(dir, declared);
  if (!fs.existsSync(file)) return;
  const problem = svgIconProblem(fs.readFileSync(file, 'utf8'));
  if (problem) report.warnings.push(declared + problem);
}

function validateThemeFiles(files, manifest, report) {
  for (const file of files) {
    if (THEME_FILE_PATTERNS.some((re) => re.test(file))) continue;
    if (file === manifest.icon) continue;
    report.errors.push('package.json files: "' + file + '" is not an allowed theme asset');
  }
  if (files.indexOf('theme.css') < 0) report.errors.push('package.json files must list theme.css');
}

function validatePluginFiles(files, manifest, report) {
  const missing = REQUIRED_PLUGIN_FILES.filter((file) => files.indexOf(file) < 0);
  if (missing.length > 0) {
    report.errors.push('package.json files must include ' + missing.join(', ') + ' (got ' + files.join(', ') + ')');
  }
  for (const file of files) {
    if (REQUIRED_PLUGIN_FILES.indexOf(file) >= 0) continue;
    if (isRootLogo(file) || file === manifest.icon) continue;
    report.errors.push(
      'package.json files: "' + file + '" is not one of ' + REQUIRED_PLUGIN_FILES.join(', ') + ', icon.<image> or manifest.icon'
    );
  }
}

function hasOwn(obj, key) {
  return !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

function endpointFieldsOf(manifest) {
  const permissions = manifest.permissions;
  return permissions && typeof permissions === 'object' ? permissions.endpointFields : undefined;
}

function schemaProperties(manifest) {
  const schema = manifest.configSchema;
  if (!schema || typeof schema !== 'object') return {};
  const properties = schema.properties;
  return properties && typeof properties === 'object' ? properties : {};
}

function propHasType(prop, type) {
  if (!prop || typeof prop !== 'object') return false;
  if (prop.type === type) return true;
  return Array.isArray(prop.type) && prop.type.indexOf(type) >= 0;
}

// Mirrors endpointSchemaProblem in the host: the named property must be
// declared in the manifest's own schema (hasOwn, so an inherited name like
// "constructor" does not count) with the shape the host reads at call time,
// and neither endpoint field may be a secret field.
function endpointPropOk(properties, name, type) {
  if (!hasOwn(properties, name)) return false;
  const prop = properties[name];
  return propHasType(prop, type) && (!prop || prop.format !== 'password');
}

function validateNetwork(manifest, source, report) {
  const network = (manifest.permissions && manifest.permissions.network) || [];
  const hasWildcard = network.some((entry) => String(entry).charAt(0) === '*');

  if (endpointFieldsOf(manifest)) {
    // Endpoint-scoped plugins reach exactly one configured TCP endpoint.
    // HTTP is unavailable to them in the host, so any host.http use in the
    // entry would work here and fail on load: flag it in the source. Host
    // literals and runtime-built hosts need no whitelist coverage — the
    // destination is the operator's config, enforced by the host.
    if (/\bhost\s*\.\s*http\b/.test(stripCommentsAndStrings(source))) {
      report.errors.push('permissions.endpointFields plugins cannot use host.http: HTTP is unavailable to endpoint-scoped plugins');
    }
    return;
  }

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
  if (KINDS.indexOf(manifest.kind) >= 0 && typeof manifest.id === 'string' && manifest.id.indexOf(KIND_PREFIXES[manifest.kind]) !== 0) {
    report.errors.push(
      'manifest.id "' + manifest.id + '" must start with "' + KIND_PREFIXES[manifest.kind] + '" for kind "' + manifest.kind + '"'
    );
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
  if (manifest.icon !== undefined && manifest.icon !== '') {
    const problem = iconPathProblem(manifest.icon);
    if (problem) report.errors.push('manifest.icon ' + problem);
  }
  // Every field of the table is optional, including the locales in it: a plugin states
  // the languages its author is willing to stand behind and leaves the rest English.
  if (manifest.i18n !== undefined) {
    const i18n = validateI18n(manifest.i18n, manifest, 'manifest.i18n');
    for (const error of i18n.errors) report.errors.push(error);
    for (const warning of i18n.warnings) report.warnings.push(warning);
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
  } else if (pkg.name.indexOf('@bangzi-dev/') === 0 && pkg.name !== '@bangzi-dev/plugin-' + manifest.id) {
    // The office scope is reserved for official packages, so anything in
    // it must follow the plugin-<id> shape exactly; a community package
    // under its author's own scope is free to name itself.
    report.errors.push('package.json name "' + pkg.name + '" must be @bangzi-dev/plugin-' + manifest.id);
  }

  if (!fs.existsSync(readmePath) || fs.readFileSync(readmePath, 'utf8').trim() === '') {
    report.errors.push('README.md is missing or empty');
  }

  const kind = manifest.kind;
  // The host refuses an install whose declared icon is not in the tarball, which
  // npm builds from the files whitelist, so both have to name the same file.
  if (typeof manifest.icon === 'string' && manifest.icon !== '' && !iconPathProblem(manifest.icon)) {
    if (!fs.existsSync(path.join(dir, manifest.icon))) {
      report.errors.push('manifest.icon "' + manifest.icon + '" is missing from the package');
    }
    if (Array.isArray(pkg.files) && pkg.files.indexOf(manifest.icon) < 0) {
      report.errors.push('package.json files must list manifest.icon "' + manifest.icon + '"');
    }
  }
  if (kind === 'theme') {
    if (manifest.entry !== undefined) report.errors.push('a theme manifest must not declare entry');
    if (manifest.configSchema !== undefined) report.errors.push('a theme manifest must not declare configSchema');
    if (manifest.permissions !== undefined) report.errors.push('a theme manifest must not declare permissions');
    if (Array.isArray(pkg.files)) validateThemeFiles(pkg.files, manifest, report);
    if (!fs.existsSync(path.join(dir, 'theme.css'))) report.errors.push('theme.css is missing');
    return report;
  }

  // A theme logo is a wordmark for the status page header, so only the marks
  // that land in a console tile are held to the square.
  validateIconGeometry(dir, manifest, report);

  if (manifest.entry === undefined) report.errors.push('manifest.entry is required');
  const network = manifest.permissions && manifest.permissions.network;
  if (!Array.isArray(network) && !(network === undefined && manifest.permissions && manifest.permissions.endpointFields)) {
    report.errors.push('manifest.permissions.network must be an array unless endpointFields is declared');
  } else {
    // A check plugin dials the target the operator configured, so an empty
    // whitelist is correct there; a notifier must declare what it calls.
    const networkList = Array.isArray(network) ? network : [];
    const endpointFields = endpointFieldsOf(manifest);
    if (kind === 'notifier' && networkList.length === 0 && !endpointFields) {
      report.errors.push('manifest.permissions.network must not be empty for a notifier without endpointFields');
    }
    if (endpointFields) {
      // Mirrors the host: a notifier only, distinct plain property names,
      // each declared (as an own schema property) with a non-secret string
      // or integer type, and never combined with the static whitelist. The
      // own-property and type checks go through helpers so a missing or
      // shapeless configSchema reports errors instead of throwing.
      const properties = schemaProperties(manifest);
      const namesValid =
        typeof endpointFields === 'object' &&
        !Array.isArray(endpointFields) &&
        typeof endpointFields.host === 'string' &&
        /^[A-Za-z][A-Za-z0-9_]*$/.test(endpointFields.host) &&
        typeof endpointFields.port === 'string' &&
        /^[A-Za-z][A-Za-z0-9_]*$/.test(endpointFields.port) &&
        endpointFields.host !== endpointFields.port;
      if (
        kind !== 'notifier' ||
        !namesValid ||
        !endpointPropOk(properties, endpointFields.host, 'string') ||
        !endpointPropOk(properties, endpointFields.port, 'integer')
      ) {
        report.errors.push(
          'permissions.endpointFields must name distinct top-level notifier config properties declared as a non-secret string (host) and integer (port)'
        );
      }
      if (networkList.length > 0) {
        report.errors.push('permissions.endpointFields cannot be combined with permissions.network');
      }
    }
    for (const entry of networkList) {
      if (typeof entry !== 'string' || entry === '' || entry.indexOf('/') >= 0 || entry.indexOf(':') >= 0) {
        report.errors.push('permissions.network entry "' + entry + '" must be a bare hostname or *.domain');
      }
      if (entry === '*') report.errors.push('permissions.network must not be the bare wildcard "*"');
    }
  }
  if (!manifest.configSchema || manifest.configSchema.type !== 'object' || !manifest.configSchema.properties) {
    report.errors.push('manifest.configSchema must be a JSON Schema object with properties');
  } else {
    // Root enum labels are display data with the same validity bar as their
    // localized overrides; validateI18n only sees them when an i18n table
    // exists, so a plugin with labels but no translations lands here.
    for (const property of Object.keys(manifest.configSchema.properties)) {
      const def = manifest.configSchema.properties[property];
      if (def && def.enumLabels !== undefined) {
        validateEnumLabels(def.enumLabels, def, 'manifest.configSchema.properties.' + property, report);
      }
    }
  }

  if (Array.isArray(pkg.files)) validatePluginFiles(pkg.files, manifest, report);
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

module.exports = {
  validateDir,
  KIND_PREFIXES,
  satisfies,
  coversEntry,
  extractHosts,
  iconPathProblem,
  stripCommentsAndStrings,
  ICON_EXTENSIONS,
  FORBIDDEN_TOKENS,
};

if (require.main === module) main(process.argv.slice(2));
