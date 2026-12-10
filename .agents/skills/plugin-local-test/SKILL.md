---
name: plugin-local-test
description: Test bangzi plugins for real against a locally running Bangzi instance before merge or publish — start an isolated instance, point its market index at a branch `registry.json` and its plugin registry at a local npm stand-in serving the exact packed tarballs, then install/enable/create-channel/test through the API. Use whenever the user asks to locally test, truly test (真实测试/联通测试), E2E or dogfood a plugin, run the test button against a real service, verify a notifier actually delivers, or test without waiting for a PR to merge or a version to publish — even if they just say "起主应用测一下" or "本地装上试试".
---

# Testing bangzi plugins against a local instance

A plugin does not need to be merged or on npm to be tested for real. The
host can be pointed at any market index and any npm-compatible registry
(**Settings → General**: `indexUrl`, `pluginRegistry`), and install takes
only `id` + `version`. So the loop is: serve the PR branch's
`registry.json` as the index, serve the packed tarballs from a tiny local
registry, install through the market API, and click the channel's test
button — inside the real goja sandbox, with the real permission checks.

Unit tests in this repo (mock host) prove logic and payload shape. This
proves the last mile the mock cannot: goja execution, `permissions.network`
enforcement by the real host, integrity verification, and the service's
response to the exact bytes the plugin sends.

## Bundled scripts

All three live in `scripts/` next to this file. They are parameterized by
environment variables; nothing about a specific plugin or machine is baked
in except where noted.

| script | purpose |
|---|---|
| `scripts/mini-registry.js` | npm-metadata + tarball stand-in (`PACKS_DIR`, `IDS`, `PORT`, optional `REGISTRY_JSON` to also serve `/registry.json` and verify pins) |
| `scripts/e2e-local.js` | settings → market → install → enable → channel → test, driven by a configs JSON file |
| `scripts/probe.js` | lighter-weight alternative: run one plugin's `test()`/`notify()` outside the app with a curl-backed synchronous `host.http`, using fake credentials |
| `scripts/first-publish.js` | manual first publish of brand-new packages (never on npm) in `--prepare` / `--publish` (one OTP) / `--pin` phases — see "First-publish bootstrap" below |

`assets/example-configs.json` has fake-credential configs for the six
webhook/SMS notifiers shipped in PR #7 (notifier-discord, notifier-slack, notifier-pagerduty,
notifier-aliyun-sms, notifier-ntfy, notifier-pushover) to copy from.

## Prerequisites

- This repo built: `bun run build` (entries are generated, gitignored —
  a clean checkout has no `index.js` and validate/tests will refuse).
- Pack tarballs whose bytes match the `integrity` pin in the
  `registry.json` you will serve. **This is the step everyone gets wrong
  the first time** (see Pitfalls): pack *after* the code is final, hash
  the tarball, and put that hash in the entry; then serve that exact file.
- A Bangzi binary: the sibling checkout (`../bangzi`) or `make run-bg`
  there. An existing `./bangzi` binary may lag the source — rebuild when
  in doubt (`make run-bg` builds; a prebuilt binary is fine when it was
  built from the same commit you think it is).
- `jq`, `curl`, `bun` (or node) on PATH.

## Workflow

### 1. Pack and pin

```bash
bun run build <id>
(cd packages/<id> && npm pack --pack-destination "$PACKS_DIR")
shasum -a 256 "$PACKS_DIR"/bangzi-dev-plugin-<id>-<version>.tgz
```

Put each `sha256:<hex>` into that plugin's `registry.json` entry
(field order per existing entries; entries sorted by `id`). Any later
edit to a file in `files` (plugin.ts, manifest, icon, README) changes
the tarball — rebuild, repack, repin. `CHANGELOG.md` is not shipped, so
editing it does not move the hash.

Unpublished versions are fine: CI's `check:integrity` skips them, and the
publish workflow re-pins from npm after the tag publish.

### 2. Start the mini registry

```bash
PACKS_DIR=… IDS=notifier-discord,notifier-slack PORT=14873 \
REGISTRY_JSON=$PWD/registry.json \
bun .agents/skills/plugin-local-test/scripts/mini-registry.js &
```

At startup it prints, per package, whether the pack's sha256 matches the
pin in `REGISTRY_JSON`. **A MISMATCH means the host will refuse the
install** (index pins are verified on install) — fix the pin or serve the
pack you hashed, do not proceed hoping.

If `REGISTRY_JSON` is set it also serves that file at `/registry.json`,
so an unpushed branch can be tested fully offline:
`INDEX_URL=http://127.0.0.1:<port>/registry.json`. If the host rejects an
http index URL, push the branch and use
`https://raw.githubusercontent.com/bangzi-dev/plugins/<branch>/registry.json`
instead — the raw branch URL, **not** jsDelivr `@main`, which caches for
up to 12 hours and will happily serve you the old index.

### 3. Start an isolated instance

Never reuse a running instance or its data dir for this. Pick a free port
(`lsof -nP -iTCP:<port> -sTCP:LISTEN` — dev machines commonly already run
8080 and 18080) and a throwaway data dir:

```bash
BANGZI_HTTP_ADDR=127.0.0.1:18081 \
BANGZI_DATA_DIR=$(mktemp -d) \
BANGZI_DEV_PASSWORD=bangzi-dev BANGZI_DEV_AUTOLOGIN=1 \
./bangzi serve        # from the bangzi checkout
```

`DEV_AUTOLOGIN=1` is loopback-only by design (the host refuses those dev
variables on wildcard/public binds); with it, API calls need no login
cookie — `make market-index` in the bangzi repo relies on the same fact.

### 4. Drive it with the e2e script

```bash
BANGZI_API=http://127.0.0.1:18081 \
INDEX_URL=… PLUGIN_REGISTRY=http://127.0.0.1:14873 \
CONFIGS_JSON=/path/to/configs.json \
bun .agents/skills/plugin-local-test/scripts/e2e-local.js
```

The script patches settings (read-modify-write, like `make market-index`),
installs each configured plugin (`POST /api/v1/market/install` —
expect `201`; a `502` with an integrity message means step 1's pin and
the served bytes disagree), enables it, creates a channel, and calls
`POST /api/v1/channels/{id}/test`. It prints one line per plugin.

### 5. Read the results like this

A test that returns `ok:false` with the **service's own error words** is a
pass for connectivity purposes — it proves the plugin's request reached
the real service and its error parsing works:

| plugin | fake-credential response that means "wiring is correct" |
|---|---|
| notifier-discord | `Unknown Webhook (code 10015) (HTTP 404)` |
| notifier-slack | `no_team` / `no_service` (HTTP 404) |
| notifier-pagerduty | `Invalid routing key (HTTP 400)` — plain text, not JSON |
| notifier-aliyun-sms | `InvalidAccessKeyId.NotFound` — the gateway looked up the key, so the signature construction was accepted well enough to get that far |
| notifier-pushover | `application token is invalid (HTTP 400)` |
| notifier-ntfy | `ok:true` — public topics need no account; use a random topic (`"topic": "AUTO"` in configs) and the delivery is fully real |

The stored message will carry goja frames (`at send (index.js:…)`) after
the plugin's own sentence — judge the sentence, and confirm no credential
ever appears in it. A network error, a permission error
(`permissions.network`), a schema rejection at channel creation, or a
transport timeout is a real failure at any stage.

### 6. Testing with real credentials

Put real configs in a JSON file **outside** both repos (never commit it,
never paste secrets into a PR). Same `--format` as
`assets/example-configs.json`. Notes per service:

- Discord/Slack/PagerDuty/Pushover test targets are free to create —
  use throwaway channels/services and revoke the webhook/key afterwards.
- Aliyun SMS: the test button sends a real, billed SMS. Use your own
  number, sign name, and a template with `${name}`/`${status}`/`${url}`.
- notifier-ntfy needs nothing: any random topic delivers.

### 7. Cleanup

Kill the instance and the mini registry by pid, delete the temp data dir,
and verify the user's pre-existing instances are untouched
(`pgrep -fl '[b]angzi serve'` before and after should differ only by your
test instance). Also stop any vendored servers you started
(`bun …/mini-registry.js`).

## First-publish bootstrap for brand-new packages

Name the package before you pack it: official ids are `<kind>-<slug>`
(`notifier-<brand>`, `check-<target>`, `theme-<style>`), the directory,
`manifest.id`, registry `id` and npm name `@bangzi-dev/plugin-<id>` are the
same string, and `validate` plus the registry test enforce it in CI. The
full naming convention (slug rules, display names) is in the README's
Plugins section.

A package npm has never seen cannot be given a trusted publisher (the
npm settings page for it does not exist yet), so its first version is
published **by hand** by a logged-in owner, then trusted publishing is
configured, then a workflow publish validates the configuration.
`scripts/first-publish.js` (this skill) batches the hand publish around
the 2FA OTP's 30-second window:

```bash
bun .agents/skills/plugin-local-test/scripts/first-publish.js --prepare [id ...]
# ... owner logs in (browser + 2FA) against the OFFICIAL registry:
#     npm login --registry=https://registry.npmjs.org
# ... owner sends a fresh 6-digit OTP; run immediately, nothing else first:
NPM_OTP=<code> bun .agents/skills/plugin-local-test/scripts/first-publish.js --publish [id ...]
bun .agents/skills/plugin-local-test/scripts/first-publish.js --pin [id ...]
```

What the phases do, and the traps each one exists for:

- **`--prepare`** does everything slow *before* any OTP exists: builds
  the entries, confirms `npm whoami` against `registry.npmjs.org`, and
  lists which packages are still unpublished (`npm view` 404). Publish
  and trust commands must use `--registry=https://registry.npmjs.org`
  explicitly — a mirror-configured `~/.npmrc` (e.g. npmmirror) cannot
  publish to the real registry and its trust endpoints return 404,
  which reads exactly like "the package does not exist".
- **`--publish`** is only the loop: whoami once, skip already-published,
  then `npm publish --access public --otp <code>` per package. One OTP
  proved reusable across a whole batch within its window (seven
  packages, ~3–5s each, landed in one window). If the window rolls over
  mid-batch it stops at the first `EOTP`, prints what remains, and a
  fresh OTP resumes — published packages are skipped, so the loop is
  idempotent. Splitting the id list is the easy way to shrink a batch
  to one window. Never let the script spend an OTP before the login
  check passes.
- **`--pin`** writes the published tarballs' sha256 into
  `registry.json`. The registry's read side lags a publish by minutes —
  the first package answers 200 after ~90s while later ones still 404 —
  so "not published yet" from the pin step right after a green publish
  is propagation lag, not failure. Retry until every pin lands; the
  publish output (`ok <pkg>@<version>`) is the ground truth meanwhile.
  Commit the pin changes to `main` afterwards (same as any registry
  change); manual publishing bypasses the workflow's automatic pin.
- **Then trusted publishing, per package** (no OTP pressure, no hurry
  except the 2-day validation clock):
  `npm trust github @bangzi-dev/plugin-<id> --repository bangzi-dev/plugins --file publish.yml --allow-publish`
  (official registry, logged-in owner; each call may ask for a browser
  2FA confirmation). A fresh configuration expires unless a publish
  succeeds *through the workflow* within two days — since the manual
  publish already consumed that version, the validating publish is the
  next patch version cut through the normal tag flow (see the
  `plugin-release` skill). Do not rerun the same tag: `npm publish`
  over an existing version fails by design and validates nothing.
- The same bootstrap applies to any package npm returns 404 for,
  however it got into the index — check with
  `curl -s https://registry.npmjs.org/@bangzi-dev%2Fplugin-<id>` rather
  than trusting the manifest version. (As of PR #7's release,
  `notifier-smtp` was in exactly this state alongside the six new
  notifiers.)
- The OTP itself ends up in the shell command that spends it; that is
  acceptable precisely because it expires in seconds. The long-lived
  authority is the login session — never write a token into the script.

## Without the app: the probe script

When the bangzi checkout is unavailable, `scripts/probe.js` runs one
plugin outside the app: it loads the built `index.js` with a host whose
`host.http.post` is a synchronous curl, so the plugin's own sync contract
is exercised against the real endpoint with fake credentials
(`PROBE_PLUGIN_DIR`, `PROBE_CONFIG_JSON`, `PROBE_MODE=test|notify`).
Interpret results exactly as in step 5. This proves request shape and
error parsing, but **not** sandbox permissions or install integrity —
prefer the full instance whenever it is available.

## Pitfalls (each learned the expensive way)

- **Pin/byte mismatch.** The host verifies the sha256 in the index entry
  *and* the sha512 in the npm metadata. Serving a re-packed tarball
  (different mtimes) against an older pin fails install even though the
  code is identical. Serve the exact files you hashed; the registry
  script's startup check exists for this.
- **`index.js` is generated and gitignored.** Packing or validating from
  a clean checkout without `bun run build` fails or ships nothing.
- **Port/data collisions.** A silently failed bind leaves you testing
  *someone else's* instance (the health check still answers 200). Check
  the log's `listening` line and your data dir, not just the probe.
- **jsDelivr `@main` caching** (up to 12h) makes a just-pushed branch
  invisible; use `raw.githubusercontent.com` for the branch URL.
- **`bun.lock`**: adding packages under `packages/` changes workspace
  membership — run `bun install` and commit the lockfile or CI's
  `--frozen-lockfile` fails in seconds.
- **Slack latency on bogus webhooks** can reach ~6s through curl (under
  the plugin's 8s request timeout, but close); inside the app the same
  call took 0.7s. Don't misread a slow fake-credential probe as a plugin
  timeout bug.
- **Service error shapes differ from the happy-path docs.** PagerDuty
  answers a malformed routing key in plain text; Slack answers many
  failures as a 200 with a non-`ok` body; Discord answers 204 with an
  empty body. The fake-credential probe is how you find these — budget
  for it on every new notifier.
- **Dev autologin env vars are loopback-gated.** Binding
  `BANGZI_DEV_AUTOLOGIN=1` to a wildcard/LAN address will be refused;
  that refusal is the feature working.

## Before you blame the plugin

Run this repo's gates first — most "plugin doesn't work" reports are
stale artifacts, not code:

```bash
bun run build && bun run validate && bun run check:registry && bun test
```

Then re-check, in order: served pack hash == index pin? instance
actually the one you started (port log line)? index URL really serving
your branch's registry (curl it)? Only then read the test-button message.
