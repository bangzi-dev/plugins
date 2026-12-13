# Bangzi plugins

[![CI](https://github.com/bangzi-dev/plugins/actions/workflows/ci.yml/badge.svg)](https://github.com/bangzi-dev/plugins/actions/workflows/ci.yml)

Official plugin monorepo for [Bangzi](https://github.com/bangzi-dev/bangzi), a
lightweight self-hosted uptime monitor. This repository *is* the market that
every console shows, so it serves three readers:
[install a plugin](#installing-one), [write one](#writing-a-plugin) for the
channel nobody shipped, and
[publish one](#publishing-an-official-plugin) once it works.

- `registry.json` — the catalogue every installed Bangzi instance reads. **This
  file is on the hot path: keep it sorted by `id` and never rewrite history of
  unrelated entries.** Each entry pins the exact tarball npm published; see
  [the schema](#registry-schema).
- `packages/` — one directory per official plugin, published to npm as
  `@bangzi-dev/plugin-<id>`.
- `devkit/` — host type declarations, a Node-compatible host mock, in-process
  protocol doubles for the check plugins, and a manifest validator.
- `runtime/` — shared plugin-side helpers, inlined into a check plugin's entry at
  build time rather than published.
- `tests/` — the test suite (Bun's runner) covering every plugin.

<details>
<summary>Contents</summary>

- [Plugins](#plugins)
  - [Naming and display names](#naming-and-display-names)
- [Themes](#themes)
- [Installing one](#installing-one)
- [The plugin contract in one minute](#the-plugin-contract-in-one-minute)
- [Writing a plugin](#writing-a-plugin)
  - [Icons](#icons)
  - [Localized text](#localized-text)
  - [The text a failure prints](#the-text-a-failure-prints)
- [Registry schema](#registry-schema)
- [Working on this repository](#working-on-this-repository)
  - [Try it on a running instance](#try-it-on-a-running-instance)
- [Contributing a community plugin](#contributing-a-community-plugin)
  - [Before you propose a notifier](#before-you-propose-a-notifier)
  - [Adding the entry](#adding-the-entry)
- [Publishing an official plugin](#publishing-an-official-plugin)
  - [Trusted publishing](#trusted-publishing)
  - [First publish of a brand-new package](#first-publish-of-a-brand-new-package)
- [License](#license)

</details>

## Plugins

| id | kind | what it does |
|---|---|---|
| [notifier-aliyun-sms](packages/notifier-aliyun-sms) | notifier | Alibaba Cloud SMS, HMAC-SHA1 signed SendSms |
| [notifier-bark](packages/notifier-bark) | notifier | Bark iOS push, the official server or a self-hosted one |
| [notifier-dingtalk](packages/notifier-dingtalk) | notifier | DingTalk group robot, signing or custom-keyword mode |
| [notifier-discord](packages/notifier-discord) | notifier | Discord incoming webhook, coloured embed |
| [notifier-feishu](packages/notifier-feishu) | notifier | Feishu custom bot with body signature |
| [notifier-ntfy](packages/notifier-ntfy) | notifier | ntfy.sh topic publishing via the JSON API |
| [notifier-pagerduty](packages/notifier-pagerduty) | notifier | PagerDuty Events API v2 incidents, trigger/resolve pair |
| [notifier-pushover](packages/notifier-pushover) | notifier | Pushover app push, down alerts at high priority |
| [notifier-resend](packages/notifier-resend) | notifier | Email through the Resend API |
| [notifier-serverchan](packages/notifier-serverchan) | notifier | ServerChan push to WeChat |
| [notifier-slack](packages/notifier-slack) | notifier | Slack incoming webhook, Block Kit blocks |
| [notifier-smtp](packages/notifier-smtp) | notifier | Email through an operator-configured SMTP server |
| [notifier-telegram](packages/notifier-telegram) | notifier | Telegram Bot API `sendMessage` |
| [notifier-wecom](packages/notifier-wecom) | notifier | WeCom group robot, markdown or text |
| [check-mongodb](packages/check-mongodb) | check | MongoDB: OP_MSG, hello, SCRAM-SHA-256, ping |
| [check-mysql](packages/check-mysql) | check | MySQL / MariaDB: handshake, auth, query, assertion |
| [check-postgres](packages/check-postgres) | check | PostgreSQL: startup, MD5 / SCRAM-SHA-256, simple query |
| [check-redis](packages/check-redis) | check | Redis: RESP, AUTH, PING, assertion command |
| [theme-aurora](packages/theme-aurora) | theme | Dark aurora gradient status page |
| [theme-paper](packages/theme-paper) | theme | Light editorial status page |
| [theme-terminal](packages/theme-terminal) | theme | Green-on-black terminal status page |

### Naming and display names

The `id` is the registry id and the npm suffix; the console prints each
package's manifest `name` — `Bark Push`, `Feishu Custom Bot`,
`WeCom Group Robot` — in whichever locale it is displaying.

Official ids carry their kind as a prefix — `notifier-<brand>`,
`check-<target>`, `theme-<style>` — and the directory, `plugin.json`'s id and the
npm name (`@bangzi-dev/plugin-<id>`) are the same string. The brand part is
the service's official name lowercased with spaces and camelCase removed
(`notifier-serverchan`, `notifier-pagerduty`); a platform brand with several
channels appends the channel (`notifier-aliyun-sms`), and a generic protocol
with no brand takes the protocol as the brand part (`notifier-smtp`). Ids
are lowercase kebab-case, globally unique across kinds, and never carry an
author, `bangzi` or a version. `validate` and the registry tests enforce
the prefix and the official npm name in CI, so a misnamed package fails
before it can be tagged. Community entries use the same id shape; only
their npm name is free to be whatever their author owns.

The display name is a separate, user-facing string: `plugin.json`'s `name` (and its
`i18n` mirrors) is `<Brand> <function>`, with the function word taken from
the mechanism — `Push` for app-push services, `Bot` for bot APIs, `Group
Robot` for group robots, `Webhook` for incoming webhooks, `Email` or `SMS`
for mail/SMS channels. The brand keeps its official capitalisation
(`PagerDuty`, `ServerChan`; `ntfy` is lowercase by its own styling), and a
Chinese name keeps a foreign brand in Latin with the function translated
(`Bark 推送`) or a domestic brand in full (`钉钉群机器人`).

## Themes

A theme restyles the public status page and ships no code, so applying one needs
no restart. Each package README has the phone-width screenshot as well.

| [theme-aurora](packages/theme-aurora) | [theme-paper](packages/theme-paper) | [theme-terminal](packages/theme-terminal) |
|---|---|---|
| [![Aurora: dark aurora gradient, translucent cards](packages/theme-aurora/screenshot.webp)](packages/theme-aurora) | [![Paper: light, editorial, serif](packages/theme-paper/screenshot.webp)](packages/theme-paper) | [![Terminal: green on black, monospace](packages/theme-terminal/screenshot.webp)](packages/theme-terminal) |
| Dark aurora gradient, translucent cards | Light and editorial, serif type | Green on black, monospace, with its own markup |

## Installing one

**Plugins → Market** in the console: install it, then turn it on. **Installed**
is where you disable a channel, upgrade it, or roll back to the version you came
from. That page is a reader of `registry.json`, so this repository decides what
the market offers: an entry pointing at a published package is the whole
distribution, with no second listing anywhere to update.

Between the click and an enabled plugin the host does four things, and they are
why an index entry carries no signature of its own:

1. It reads the version's document from npm, takes the sha512 advertised there,
   and refuses the tarball unless the bytes hash to that value
   (`internal/plugin/market/npm.go` in the Bangzi repository).
2. It unpacks only the names a plugin package may contain — `package.json`,
   `manifest.json`, `index.js`, `README.md`, `theme.css`, `status.html`, a root
   icon such as `icon.svg`, and anything under `assets/` or `templates/`. A file
   outside that list fails the install rather than being skipped, so a package
   cannot ship a surprise and learn later that the host ignored it.
3. It shows the permissions the manifest declares, and the network hosts the
   plugin will be allowed to reach, before you confirm.
4. It trial-runs the built entry. A plugin that cannot compile or initialize is
   never enabled.

Install accepts an `id` and a `version` from the index and nothing else — there
is no install from a path, a URL or an uploaded archive. A plugin that is not on
npm therefore cannot be installed by anyone, including whoever wrote it, which is
what [trying it on a running instance](#try-it-on-a-running-instance) works
around.

## The plugin contract in one minute

The host loads a plugin as **one self-contained CommonJS file** with **zero
runtime dependencies**. Inside the sandboxed **goja** runtime there is no
`require`, no `setTimeout`, no `async`/`await`, no `fetch`, no `Buffer`, no
`process`. The only capability is the `host.*` object, and the host enforces the
manifest permissions on every call.

```js
module.exports = {
  notify: function (event, config) { /* ... */ },
  test: function (config) { /* ... */ },
};
```

That is what the host evaluates, and a `plugin.ts` reaches it with
`export = plugin;` — the one form that both bundles to this assignment and types
a `require()` of the shared runtime.

Check plugins export `check(ctx)` and return `{ok, latencyMs, message}`; a theme
exports nothing, because there is no code in one.

## Writing a plugin

Every package is a folder under `packages/<id>/` with a `package.json`, a
`plugin.json` declaring the host-facing metadata (id, kind, permissions,
configSchema, i18n), and a `README.md` of its
own, plus whatever its kind needs:

- **notifier** — `plugin.ts` and the `index.js` built from it. `notify(event,
  config)` sends the alert, `test(config)` answers the console's test button, and
  both read the operator's values against the manifest's `configSchema`.
- **check** — `plugin.ts`, its built `index.js`, and `check.test.js`. `check(ctx)`
  returns `{ok, latencyMs, message}`, and its test runs against the devkit's
  in-process protocol doubles rather than a database you have to have running.
- **theme** — `theme.css`, and `templates/status.html` only when the theme needs
  markup the built-in page does not have (`theme-terminal` is the one that does).
  No entry, no permissions and no config form: a theme declares nothing the host
  has to grant, which is why applying one needs no restart.

Every code package is generated: its source is `plugin.ts` and `bun run build`
writes `index.js`, which inlines the byte helpers, socket reader, SCRAM math, and
assertion comparison from [`runtime/`](runtime/) — a private workspace package
that never reaches a tarball. The same build renders `manifest.json` for every
package — themes included — from the package's two declarations: version,
author and homepage come from `package.json`'s npm fields, everything host-only
from `plugin.json`. The declaration itself never ships, exactly like `plugin.ts`. TypeScript is the only source language, so
`bun run check:types` reads all of it against
[`devkit/host.d.ts`](devkit/host.d.ts). The **artifact** is what validates and
publishes: build before anything else, and never edit a generated `index.js` or
`manifest.json` by hand.

**There is no scaffolder.** `scripts/` holds a bundler and two auditors, so the
way to start is to copy the package of the kind you want and rename it:

- a notifier: [`notifier-serverchan`](packages/notifier-serverchan) is the shortest at 105 lines,
  or [`notifier-bark`](packages/notifier-bark) if you want the host-allowlist check and the failure
  sentences below already in place;
- a check: [`check-redis`](packages/check-redis), the smallest protocol;
- a theme: [`theme-paper`](packages/theme-paper), which is a stylesheet, a
  `plugin.json`, and nothing else.

Rename what carries the id: `id` in the package's `plugin.json`, the
package's `name` (which has to be
`@bangzi-dev/plugin-<id>`), and `repository.directory` in `package.json`. There is
one `version` field (in `package.json`; the generated manifest carries it), a notifier's
`permissions.network` may not be empty, and `entry` in `plugin.json` has to stay
`index.js` — `bun run validate` checks exactly those, plus that the package
declares no runtime dependency. Then `bun run build <id>` before anything else
reads the package.

### Icons

A console icon is optional: add a square `icon.svg` (or `icon.png`) to the
package root and list it in `package.json` `files`, or set `manifest.icon` to a
package-relative path such as `assets/icon.png` when the file needs to live
somewhere else. The host serves it at
`GET /api/v1/plugins/<id>/icon` as image bytes only — a `<script>` inside an
SVG cannot run — and the console falls back to a kind glyph when a plugin ships
nothing.

For SVG icons the console crops the file into a square tile, so keep a **square
`viewBox`** and let the mark occupy roughly 76% of it, centered. Simple Icons
draw their artwork edge to edge inside `0 0 24 24`, which reads larger than a
mark that carries its own margin: widen the `viewBox` around the path rather
than scaling the path, as the six official marks here do. `validate` warns on a
non-square `viewBox`; a theme logo is exempt because it is a wordmark for the
status page header, not a tile.

### Localized text

A plugin's text is localizable, optionally and in part. `name`, `description` and
every `configSchema` property's `title`/`description` are the English defaults, and
an `i18n` table adds whichever languages its author is willing to keep current.
Enum options are localized the same way: put display labels on the schema property
as `enumLabels` (keyed by stored enum value, English root, max 80 code points) and
override them per value under `i18n.<locale>.config.<property>.enumLabels`.
Resolution is per value — locale chain, then the English root labels, then the raw
stored value — and the stored value itself never changes. A label for a value the
`enum` does not declare is a validation error:

```json
"i18n": {
  "zh": {
    "name": "钉钉群机器人",
    "description": "把可用性告警推送到钉钉群机器人，支持加签和自定义关键词",
    "config": { "accessToken": { "title": "访问令牌" } }
  },
  "ja": {
    "name": "DingTalk グループロボット",
    "description": "可用性のアラートを DingTalk のグループロボットに送信します。署名とカスタムキーワードに対応しています。"
  }
}
```

Keys are locale tags — `language[-Script][-REGION]`, so `ja`, `pt-BR` and
`zh-Hant-TW` are all valid, sixteen locales at most. There is no `en` key, and
`validate` refuses one at any specificity (`en-US` included): the root fields
already are the English text, and a second copy of a string is a fork that drifts.
Every field is optional and falls back on its own, which is what the `ja` block
above is for — a Japanese reader gets a Japanese name and description over the
English `Access token` label, a complete answer rather than a half-finished one. A
reader takes the most specific tag that exists, dropping one subtag at a time:
`zh-TW` reads `zh-TW`, then `zh`, then English, and never `zh-CN`, because
Simplified text in front of a Traditional interface is a worse wrong answer than
English is. A theme may localize its name and description and has no config form to
localize.

A locale is worth what the console can switch to, and the console speaks English
and Chinese today, so an added language is a promise to keep the table current
rather than a switch you flip. What the table does immediately is keep the
English honest: `validate` warns when a root `name` or `description` carries
Chinese, kana or hangul, because a string holding two languages is the workaround
this table replaces — the console cannot choose which half of it to show.

Picking the language is the console's job, not the plugin's: an entry file behaves
identically in every language, which is why `hostApiVersion` says nothing about
this table — a label is not a capability. `registry.json` carries the same table
per entry, and `bun run check:registry` fails when the two copies disagree; a
plugin that answers to one name on the market page and another on its own card is
the failure that rule exists to keep out.

### The text a failure prints

**A failure the operator reads is text this repository wrote.** A host call that
cannot complete throws a goja `GoError`, and an uncaught one is stored with the
worker's own frame — `GoError: host: POST <url>: … at github.com/…worker…(native)`
— which for the webhook channels also quotes the credential that rides in the URL.
Each notifier therefore catches its single call and rethrows a sentence of its own:
`<id>: could not reach <host>: <reason>`, where the reason is what follows Go's
`Post "..."` wrapper. The four-line helper is duplicated per entry on purpose:
pulling [`runtime/`](runtime/) into a notifier to share it grew `notifier-bark/index.js`
from 3.5 KB to 18.6 KB, because that package ends in an object export and nothing
in it can be tree-shaken.

The checks already carry that runtime, so the same rule lives there once: dial
with `rt.connect()` rather than `host.net.connect()` and the dial — plus every
read, write, upgrade and close on the handle it returns — arrives as
`read from <address>: <reason>`. A handle carries no address, so the wrapper
supplies the one it dialed, and a bare one-word host tag (`write: …`) is dropped
because the sentence already names the operation.

## Registry schema

`registry.json` is versioned, and a host refuses a version it does not
understand rather than ignoring fields it has never been taught:

| version | what it means |
|---|---|
| 1 | the original catalogue; entries carry no pin |
| 2 | every entry carries `integrity`, and a host that claims 2 refuses an entry without one |

`integrity` is `sha256:<hex>` over the **packed tarball npm serves** — not over
this checkout. The two differ as soon as the working tree moves ahead of a
release (an icon added locally after a release, for instance), so the pin
is computed from the published artifact:

```bash
bun run registry:pin notifier-bark   # one package, after publishing it
bun run registry:pin        # every entry that is stale
bun run check:integrity     # CI: download each published tarball and compare
```

`check:integrity` skips a version npm does not have yet, because a release pull
request necessarily lands before the publish that creates it. The publish
workflow closes that gap: right after `npm publish`, its pin step asks npm for
the tarball it just stored and commits the new hash to `main`. That step races
npm's read-side propagation, though — in the first minutes after a publish the
version document still answers 404, the step records nothing, and the catalogue
is left pairing the new version with the previous version's hash (which the host
refuses). When that happens, wait for the version to read back, run
`bun run registry:pin <id>` yourself, and land the pin by pull request.

What the pin buys: a host that downloads bytes which are not the ones the
catalogue named refuses to install them, which covers a tampered artifact in
transit, a stale cache, or a mirror that serves something else. What it cannot
buy: a compromised `registry.json` can name any package and any hash, so the
index itself is still the thing to trust. Signing it is the open follow-up on
the host side.

## Working on this repository

```bash
bun install
bun run build           # plugin.ts -> index.js for every code package
bun run validate        # manifest, files whitelist, zero deps, network coverage
bun run check:types     # `bun check` over the sandboxed sources, against host.d.ts
bun run check:registry  # registry.json vs packages on disk
bun run check:integrity # every integrity pin vs the tarball npm actually stored
bun run registry:pin    # fill or refresh the integrity pins (after a publish)
bun run check:changelog # every package's CHANGELOG.md vs the version it ships (--changed <ref> adds the PR gate)
bun run check:pack      # tarball contents vs what the host accepts, plus devkit and the private members
bun test                # a package's own tests live in its directory; `bun test <id>` runs one
```

Each package carries its own tests — notifiers in `tests/notifiers.test.js` until
they grow, check plugins in `packages/<id>/check.test.js` against the devkit's
protocol doubles — while `tests/` keeps the repository-wide invariants: the shared
runtime, bundle freshness, `registry.json` and the changelogs.

Every package keeps a `CHANGELOG.md` next to its manifest, in
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format: an
`## [Unreleased]` section on top, then one `## [x.y.z] - YYYY-MM-DD` section per
release, newest first, with `Added` / `Changed` / `Deprecated` / `Removed` /
`Fixed` / `Security` subsections. Write incoming changes under `[Unreleased]` as
you go, and at release time rename that heading to the new version and date. CI
enforces the pairing both ways — `bun run check:changelog` requires the topmost
release section to be the version in `package.json`/`manifest.json`, and on a
pull request (`--changed <base>`) a version that moved without its
`CHANGELOG.md` changing in the same diff fails the build. The publish workflow
re-checks the tagged package before anything reaches npm. The changelog is deliberately *not* listed in a package's `files`: npm would ship it in the
tarball and the host's unpack whitelist would refuse the install, so it stays a
repository record rather than a shipped asset.

See [`devkit/README.md`](devkit/README.md) for the development workflow, the
mock host's HTTP and TCP scripting, and the fake protocol servers.

### Try it on a running instance

A plugin cannot be installed from a folder, so the loop runs through the two URLs
on **Settings → General**:

- **Market index URL** — your own `registry.json`, for instance the raw file on
  your fork:
  `https://raw.githubusercontent.com/you/plugins/main/registry.json`. The market
  lists that entry as `community` and installs it like any other.
- **Plugin registry URL** — the npm-compatible registry the tarball comes from, so
  a Verdaccio-style registry on your machine can serve a package that never
  reaches public npm. Integrity still has to come back as a sha512 from that
  registry, or the install is refused.

The Bangzi repository turns the first of those into one command: `make
market-index URL=...` logs in and changes only that setting. The defaults are
`https://cdn.jsdelivr.net/gh/bangzi-dev/plugins@main/registry.json` and
`https://registry.npmjs.org`.

## Contributing a community plugin

Community plugins live in **their own repository** under their author's name;
this repository only stores a pointer to them.

### Before you propose a notifier

The host ships one built-in channel, a templated webhook, and most services are
already covered by it: anything that takes a fixed JSON `POST` with a token in
the URL or the body is a template away from working, with no package to write, no
review to wait for and nothing to install. A plugin earns its place doing what a
template cannot — signing what it sends, which is why `notifier-dingtalk` and `notifier-feishu`
exist; making a second call that needs the first one's answer; or reading the
response closely enough to tell a refused token from an unreachable host.

One entry per service. If a service is already listed and yours is a different
approach to it, say in the pull request, in your package's `README.md`, and in
the entry's `description` what yours does that the listed one cannot. Two market
entries nobody can tell apart is a coin flip handed to whoever is installing.

### Adding the entry

1. Publish your plugin to npm (any package name you own).
2. Open a pull request that adds **one entry** to `registry.json`, sorted by
   `id`, with `source: "community"`:

   ```json
   {
     "id": "notifier-my-plugin",
     "name": "My Plugin",
     "version": "1.0.0",
     "description": "One sentence.",
     "author": "your-handle",
     "npmPackage": "your-scope/bangzi-plugin-mine",
     "source": "community",
     "kind": "notifier",
     "hostApiVersion": "^1.0.0",
     "homepage": "https://github.com/you/your-plugin"
   }
   ```

3. CI checks the entry's shape; a maintainer reviews it and merges. The plugin
   then appears in the marketplace, clearly marked as community-maintained and
   not reviewed by the Bangzi team.

A `source: "community"` entry may add `"icon": "packages/notifier-my-plugin/icon.svg"`,
but the image itself has to be committed to this repository: the console only
loads a market icon from the origin that served `registry.json`, so a link to
your own repository would be refused. It may also add `"i18n"` with the same shape
as the manifest's, which is what the marketplace page localizes; the installed
plugin is localized from the generated `manifest.json` in your package.

To contribute an **official** plugin, add a package under `packages/` (the
`registry:gen` step catalogues it as `source: "official"` from its declaration),
and make sure `bun run build`,
`bun run validate`, `bun run check:pack` and `bun test` pass.

## Publishing an official plugin

1. Bump `version` in `packages/<id>/package.json` — `manifest.json` is generated
   from it at build time, so there is no second copy to bump or keep in step.
2. Run `bun run registry:gen` to refresh the matching `registry.json` entry from
   the declarations. The previous integrity pin carries over; the publish
   workflow re-pins it from npm once the tarball exists.
3. Turn the `[Unreleased]` section of `packages/<id>/CHANGELOG.md` into
   `## [<version>] - YYYY-MM-DD` and leave a fresh empty `[Unreleased]` above it.
   CI rejects a version bump whose diff does not touch the changelog, and the
   publish workflow re-checks that the tagged version is documented.
4. Push the path tag `plugin-<id>/v<version>`, for example:

   ```bash
   git tag plugin-<id>/v<version> && git push origin plugin-<id>/v<version>
   ```

   The `Publish plugin` workflow builds that one package, validates the artifact,
   checks the changelog documents the tagged version, checks the tag version
   against `package.json` and `manifest.json`, runs the
   tests, audits the tarball against the files the host accepts, and publishes it
   to npm.

### Trusted publishing

That last step needs no stored credential. The job holds `id-token: write`, so
npm authenticates the workflow itself through [trusted
publishing](https://docs.npmjs.com/trusted-publishers/), which is configured
once per package:

```bash
npm trust github @bangzi-dev/plugin-<id> \
  --repository bangzi-dev/plugins --file publish.yml --allow-publish
```

A fresh configuration expires unless a publish succeeds from it within two
days, and a created one cannot be edited — revoke and recreate. `NPM_TOKEN` is
only a fallback, and the job runs on Node 24 because npm 11.5.1 is the first
release that speaks OIDC while Node 22 still bundles npm 10.

### First publish of a brand-new package

Trusted publishing can only be
configured for a package npm has seen, so a new package's first version is
published by hand, by a logged-in owner, before `npm trust` can be set up.
Its first-publish script, in the [`plugin-local-test` skill](.agents/skills/plugin-local-test/SKILL.md), batches that: `--prepare`
does everything slow (build, login check, unpublished list) *before* an OTP
exists, `--publish` spends one OTP on the fast publish loop (already-published
packages are skipped, so a fresh OTP resumes after an `EOTP` stop), and `--pin`
writes the published tarballs' sha256 into `registry.json`. Publish and trust
commands must use `--registry=https://registry.npmjs.org` — a mirror-configured
`.npmrc` cannot reach the trust endpoints. Within two days of configuring trust,
cut the next patch version through the workflow so the configuration validates.

5. Confirm the version is on npm before believing the release is missing:

   ```bash
   curl -s https://registry.npmjs.org/@bangzi-dev%2Fplugin-<id>/<version> | jq .version
   ```

   Read the version document rather than the package's `latest`, and expect both
   to answer 404 or a stale version for a few minutes after a green run — the
   registry's read side is cached. The run log is not, so when a 404 matters, look
   for the publish notice there:

   ```bash
   gh run view <run-id> --log | grep -E "npm notice (name|version)|^\+ @bangzi"
   ```

   The same lag makes a re-attempted run answer `You cannot publish over the
   previously published versions` — that is the first run having succeeded, not
   the pipeline breaking.

Push **one tag per command**: several refs in a single `git push` arrive as one
push event that matches no tag filter, so no run starts, no job fails, and the
tags sit on the remote looking released while npm stays empty. A batch already
pushed that way recovers by deleting and re-pushing each tag, since pushing an
existing tag is a no-op.

When releasing several packages at once, publish them all and merge the
`registry.json` bump only after every version reads back from npm. The index is
fetched by every installed instance, usually through
`https://cdn.jsdelivr.net/gh/bangzi-dev/plugins@main/registry.json`, so a merged
bump advertises a version the registry does not have and the marketplace offers
an install that cannot resolve. That same distinction explains a market page
showing an older version than the `manifest.json` you are reading: the page
reports the published index, not a working tree — and because jsDelivr caches the
`@main` branch-to-commit mapping for up to twelve hours, a finished release can
trail in the marketplace for that long even though npm has it already. The
`Purge index cache` workflow (.github/workflows/purge-index-cache.yml) clears
that cache whenever a push to `main` changes `registry.json`, so in practice a
merged index change arrives within a minute; the twelve hours is the fallback
when a purge is missed. The index
address is a setting (`indexUrl`, defaulting to the URL above), so an instance can
be pointed at a pinned commit or at
`https://raw.githubusercontent.com/bangzi-dev/plugins/main/registry.json` to read
through that cache.

The repository is never renamed and `main` is protected.

## License

Apache-2.0.
