#!/usr/bin/env bun
'use strict';

// First publish of a brand-new plugin package to npm, by hand, in batch.
//
// Trusted publishing cannot be configured for a package npm has never
// seen, so the first version of each package is published locally by a
// logged-in owner. That needs a 2FA one-time password, which lives for
// one 30-second TOTP step (npm accepts the neighbouring step too), so
// the work is split into phases and only the publish loop is fast:
//
//   --prepare   everything slow, done BEFORE anyone asks for an OTP:
//               build the entries, confirm the login, and list which
//               packages are still unpublished.
//   --publish   the fast loop: one OTP in, `npm publish` per pending
//               package, already-published ones skipped (safe to resume
//               with a fresh OTP after an EOTP stop).
//   --pin       after publishing: pin each tarball's sha256 into
//               registry.json via scripts/update-integrity.js (no OTP
//               needed; run any time once the versions are on npm).
//               The registry's read side lags a publish by minutes, so
//               "not published yet" right after a successful publish is
//               propagation lag — retry until it pins.
//
// Usage (from anywhere inside the checkout, or set PLUGINS_ROOT):
//   bun .agents/skills/plugin-local-test/scripts/first-publish.js --prepare [id ...]
//   NPM_OTP=123456 bun .agents/skills/plugin-local-test/scripts/first-publish.js --publish [id ...]
//   bun .agents/skills/plugin-local-test/scripts/first-publish.js --pin [id ...]
//
// Defaults cover the renamed notifiers, which have never been on npm
// under their notifier-* names. Pass ids to publish a subset — a smaller
// batch is the easy way to stay inside one OTP window. Publishing uses
// the official registry explicitly: a mirror-configured .npmrc cannot
// publish to registry.npmjs.org, and its trust endpoints 404.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REGISTRY = 'https://registry.npmjs.org';
const DEFAULT_IDS = [
  'notifier-aliyun-sms',
  'notifier-bark',
  'notifier-dingtalk',
  'notifier-discord',
  'notifier-feishu',
  'notifier-ntfy',
  'notifier-pagerduty',
  'notifier-pushover',
  'notifier-resend',
  'notifier-serverchan',
  'notifier-slack',
  'notifier-smtp',
  'notifier-telegram',
  'notifier-wecom',
];

function findRoot() {
  if (process.env.PLUGINS_ROOT) return process.env.PLUGINS_ROOT;
  for (const start of [process.cwd(), __dirname]) {
    let dir = start;
    for (;;) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.name === 'bangzi-plugins' && fs.existsSync(path.join(dir, 'packages'))) return dir;
      } catch { /* keep walking */ }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  console.error('error: cannot find the bangzi-plugins repo root (set PLUGINS_ROOT)');
  process.exit(2);
}

const ROOT = findRoot();

function parseArgs(argv) {
  const modes = ['--prepare', '--publish', '--pin'];
  const mode = argv.find((a) => modes.includes(a));
  const ids = argv.filter((a) => !a.startsWith('--') && !modes.includes(a));
  const otpArg = argv.find((a) => a.startsWith('--otp='));
  return {
    mode: mode ? mode.slice(2) : null,
    ids: ids.length ? ids : DEFAULT_IDS.slice(),
    otp: otpArg ? otpArg.slice('--otp='.length) : process.env.NPM_OTP || '',
  };
}

function readPackages(ids) {
  return ids.map((id) => {
    const dir = path.join(ROOT, 'packages', id);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return { id, dir, name: pkg.name, version: pkg.version };
  });
}

function run(cmd, args, opts) {
  return spawnSync(cmd, args, Object.assign({ cwd: ROOT, encoding: 'utf8' }, opts));
}

function isPublished(pkg) {
  const res = run('npm', ['view', `${pkg.name}@${pkg.version}`, 'version', '--registry', REGISTRY]);
  return res.status === 0 && String(res.stdout).trim() === pkg.version;
}

function loggedInUser() {
  const res = run('npm', ['whoami', '--registry', REGISTRY]);
  return res.status === 0 ? String(res.stdout).trim() : '';
}

const SELF = '.agents/skills/plugin-local-test/scripts/first-publish.js';

function prepare(pkgs) {
  console.log('building entries...');
  const build = run('bun', ['run', 'scripts/build.js', ...pkgs.map((p) => p.id)], { stdio: 'inherit' });
  if (build.status !== 0) {
    console.error('error: build failed');
    process.exit(1);
  }

  const user = loggedInUser();
  if (!user) {
    console.error('error: not logged in to ' + REGISTRY);
    console.error('       run: npm login --registry=' + REGISTRY + '  (browser + 2FA)');
    process.exit(2);
  }
  console.log('logged in as ' + user);

  let pending = 0;
  for (const pkg of pkgs) {
    if (isPublished(pkg)) {
      console.log(`skip   ${pkg.name}@${pkg.version} (already on npm)`);
    } else {
      console.log(`pending ${pkg.name}@${pkg.version}`);
      pending++;
    }
  }
  if (pending === 0) {
    console.log('nothing to publish');
    return;
  }
  console.log(`\nready: ${pending} package(s) pending. Everything slow is done;`);
  console.log('when the OTP arrives run immediately:');
  console.log(`  NPM_OTP=<code> bun ${SELF} --publish ` + pkgs.map((p) => p.id).join(' '));
}

function publish(pkgs, otp) {
  if (!/^\d{6}$/.test(otp || '')) {
    console.error('error: --publish needs a 6-digit OTP via --otp=<code> or NPM_OTP=<code>');
    process.exit(2);
  }
  const user = loggedInUser();
  if (!user) {
    console.error('error: not logged in to ' + REGISTRY + '; refusing to spend the OTP');
    process.exit(2);
  }
  console.log('logged in as ' + user + '; OTP window started');

  const pending = [];
  for (const pkg of pkgs) {
    if (isPublished(pkg)) console.log(`skip   ${pkg.name}@${pkg.version} (already on npm)`);
    else pending.push(pkg);
  }

  let done = 0;
  for (const pkg of pending) {
    const t0 = Date.now();
    const res = run('npm', ['publish', '--access', 'public', '--otp', otp, '--registry', REGISTRY], { cwd: pkg.dir });
    if (res.status === 0) {
      done++;
      console.log(`ok     ${pkg.name}@${pkg.version} (${Date.now() - t0}ms)`);
    } else {
      console.error(`FAIL   ${pkg.name}@${pkg.version} (${Date.now() - t0}ms)`);
      console.error(String(res.stderr || res.stdout || '').split('\n').slice(-8).join('\n'));
      const remaining = pending.slice(pending.indexOf(pkg) + 1).map((p) => p.id);
      console.error(`stopped after ${done} publish(es).` +
        (remaining.length ? ` remaining: ${remaining.join(', ')} — rerun --publish with a fresh OTP; published ones are skipped.` : ''));
      process.exit(1);
    }
  }
  console.log(`published ${done} package(s). next, without OTP pressure:`);
  console.log(`  bun ${SELF} --pin ` + pkgs.map((p) => p.id).join(' '));
  console.log('  npm trust github <pkg> --repository bangzi-dev/plugins --file publish.yml --allow-publish   (per package)');
}

function pin(pkgs) {
  const res = run('bun', ['run', 'scripts/update-integrity.js', ...pkgs.map((p) => p.id)], { stdio: 'inherit' });
  process.exit(res.status || 0);
}

function main() {
  const { mode, ids, otp } = parseArgs(process.argv.slice(2));
  if (!mode) {
    console.error('usage: first-publish.js --prepare|--publish|--pin [id ...]');
    process.exit(2);
  }
  const pkgs = readPackages(ids);
  if (mode === 'prepare') prepare(pkgs);
  else if (mode === 'publish') publish(pkgs, otp);
  else pin(pkgs);
}

if (require.main === module) main();
