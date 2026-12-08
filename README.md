# Bangzi plugins

Official plugin monorepo for [Bangzi](https://github.com/bangzi-dev/bangzi), a
lightweight self-hosted uptime monitor.

- `registry.json` — the catalogue every installed Bangzi instance reads. **This
  file is on the hot path: keep it sorted by `id` and never rewrite history of
  unrelated entries.**
- `packages/` — one directory per official plugin, published to npm as
  `@bangzi-dev/plugin-<id>`.
- `devkit/` — host type declarations, a Node-compatible host mock, in-process
  protocol doubles for the check plugins, and a manifest validator.
- `runtime/` — shared plugin-side helpers, inlined into a check plugin's entry at
  build time rather than published.
- `tests/` — the test suite (Bun's runner) covering every plugin.

## Plugins

| id | kind | what it does |
|---|---|---|
| `dingtalk` | notifier | DingTalk group robot, signing or custom-keyword mode |
| `feishu` | notifier | Feishu custom bot with body signature |
| `wecom` | notifier | WeCom group robot, markdown or text |
| `serverchan` | notifier | Server酱 push |
| `bark` | notifier | Bark iOS push |
| `telegram` | notifier | Telegram Bot API `sendMessage` |
| `resend` | notifier | Email through the Resend API |
| `check-mysql` | check | MySQL / MariaDB: handshake, auth, query, assertion |
| `check-postgres` | check | PostgreSQL: startup, MD5 / SCRAM-SHA-256, simple query |
| `check-redis` | check | Redis: RESP, AUTH, PING, assertion command |
| `check-mongodb` | check | MongoDB: OP_MSG, hello, SCRAM-SHA-256, ping |
| `theme-terminal` | theme | Green-on-black terminal status page |
| `theme-paper` | theme | Light editorial status page |
| `theme-aurora` | theme | Dark aurora gradient status page |

## The plugin contract in one minute

The host loads a plugin as **one self-contained CommonJS file** with **zero
runtime dependencies**. Inside the sandboxed **goja** runtime there is no
`require`, no `setTimeout`, no `async`/`await`, no `fetch`, no `Buffer`, no
`process`. The only capability is the `host.*` object, and the host enforces the
manifest permissions on every call.

A package is `package.json`, `manifest.json`, an entry, and `README.md`; themes
ship assets instead of an entry. Every code package is generated: its source is
`plugin.ts` and `bun run build` writes `index.js`, which inlines the byte
helpers, socket reader, SCRAM math, and assertion comparison from
[`runtime/`](runtime/) — a private workspace package that never reaches a
tarball. TypeScript is the only source language, so `bun run check:types` reads
all of it against [`devkit/host.d.ts`](devkit/host.d.ts). The **artifact** is
what validates and publishes: build before anything else, and never edit a
generated `index.js` by hand.

A console icon is optional: add a square `logo.svg` (or `logo.png`) to the
package root and list it in `package.json` `files`, or set `manifest.icon` to a
package-relative path such as `assets/icon.png` when the file needs to live
somewhere else. The host serves it at
`GET /api/v1/plugins/<id>/icon` as image bytes only — a `<script>` inside an
SVG cannot run — and the console falls back to a kind glyph when a plugin ships
nothing.

For SVG icons the console crops the file into a square tile, so keep a **square
`viewBox`** and let the mark occupy roughly 76% of it, centred. Simple Icons
draw their artwork edge to edge inside `0 0 24 24`, which reads larger than a
mark that carries its own margin: widen the `viewBox` around the path rather
than scaling the path, as the six official marks here do. `validate` warns on a
non-square `viewBox`; a theme logo is exempt because it is a wordmark for the
status page header, not a tile.

```js
module.exports = {
  notify: function (event, config) { /* ... */ },
  test: function (config) { /* ... */ },
};
```

That is what the host evaluates, and a `plugin.ts` reaches it with
`export = plugin;` — the one form that both bundles to this assignment and types
a `require()` of the shared runtime.

Check plugins export `check(ctx)` and return `{ok, latencyMs, message}`; themes
ship assets only (no JS, no entry, no permissions).

A plugin's text is localizable, optionally and in part. `name`, `description` and
every `configSchema` property's `title`/`description` are the English defaults, and
an `i18n` table adds whichever languages its author is willing to keep current:

```json
"i18n": {
  "zh": {
    "name": "钉钉群机器人",
    "description": "把可用性告警推送到钉钉群机器人，支持加签和自定义关键词",
    "config": { "accessToken": { "title": "访问令牌" } }
  }
}
```

Keys are locale tags (`zh`, `zh-TW`, `zh-Hans-CN`). There is no `en` key: the root
fields already are the English text, and a second copy of a string is a fork that
drifts. Every field is optional and falls back on its own, so shipping one
translated name is a complete answer rather than a half-finished one. A reader
takes the most specific tag that exists, dropping one subtag at a time — `zh-TW`
reads `zh-TW`, then `zh`, then English, and never `zh-CN`, because Simplified text
in front of a Traditional interface is a worse wrong answer than English is. A
theme may localize its name and description and has no config form to localize.

Picking the language is the console's job, not the plugin's: an entry file behaves
identically in every language, which is why `hostApiVersion` says nothing about
this table — a label is not a capability. `registry.json` carries the same table
per entry, and `bun run check:registry` fails when the two copies disagree; a
plugin that answers to one name on the market page and another on its own card is
the failure that rule exists to keep out.

**A failure the operator reads is text this repository wrote.** A host call that
cannot complete throws a goja `GoError`, and an uncaught one is stored with the
worker's own frame — `GoError: host: POST <url>: … at github.com/…worker…(native)`
— which for the webhook channels also quotes the credential that rides in the URL.
Each notifier therefore catches its single call and rethrows a sentence of its own:
`<id>: could not reach <host>: <reason>`, where the reason is what follows Go's
`Post "..."` wrapper. The four-line helper is duplicated per entry on purpose:
pulling [`runtime/`](runtime/) into a notifier to share it grew `bark/index.js`
from 3.5 KB to 18.6 KB, because that package ends in an object export and nothing
in it can be tree-shaken.

The checks already carry that runtime, so the same rule lives there once: dial
with `rt.connect()` rather than `host.net.connect()` and the dial — plus every
read, write, upgrade and close on the handle it returns — arrives as
`read from <address>: <reason>`. A handle carries no address, so the wrapper
supplies the one it dialled, and a bare one-word host tag (`write: …`) is dropped
because the sentence already names the operation.

## Working on this repository

```bash
bun install
bun run build           # plugin.ts -> index.js for every code package
bun run validate        # manifest, files whitelist, zero deps, network coverage
bun run check:types     # `bun check` over the sandboxed sources, against host.d.ts
bun run check:registry  # registry.json vs packages on disk
bun run check:pack      # tarball contents vs what the host accepts, plus devkit and the private members
bun test                # a package's own tests live in its directory; `bun test <id>` runs one
```

Each package carries its own tests — notifiers in `tests/notifiers.test.js` until
they grow, check plugins in `packages/<id>/check.test.js` against the devkit's
protocol doubles — while `tests/` keeps the repository-wide invariants: the shared
runtime, bundle freshness, and `registry.json`.

See [`devkit/README.md`](devkit/README.md) for the development workflow.

## Contributing a community plugin

Community plugins live in **their own repository** under their author's name;
this repository only stores a pointer to them.

1. Publish your plugin to npm (any package name you own).
2. Open a pull request that adds **one entry** to `registry.json`, sorted by
   `id`, with `source: "community"`:

   ```json
   {
     "id": "my-plugin",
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

A `source: "community"` entry may add `"icon": "packages/my-plugin/logo.svg"`,
but the image itself has to be committed to this repository: the console only
loads a market icon from the origin that served `registry.json`, so a link to
your own repository would be refused. It may also add `"i18n"` with the same shape
as the manifest's, which is what the marketplace page localizes; the installed
plugin is localized from `manifest.json` in your package.

To contribute an **official** plugin, add a package under `packages/`, register
it in `registry.json` with `source: "official"`, and make sure `bun run build`,
`bun run validate`, `bun run check:pack` and `bun test` pass.

## Publishing an official plugin

1. Bump `version` in **both** `packages/<id>/package.json` and
   `packages/<id>/manifest.json` — they must be identical.
2. Update the matching `registry.json` entry (same version).
3. Push the path tag `plugin-<id>/v<version>`, for example:

   ```bash
   git tag plugin-dingtalk/v1.1.0 && git push origin plugin-dingtalk/v1.1.0
   ```

   The `Publish plugin` workflow builds that one package, validates the artifact,
   checks the tag version against `package.json` and `manifest.json`, runs the
   tests, audits the tarball against the files the host accepts, and publishes it
   to npm.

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

4. Confirm the version is on npm before believing the release is missing:

   ```bash
   curl -s https://registry.npmjs.org/@bangzi-dev%2Fplugin-bark/1.1.0 | jq .version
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
trail in the marketplace for that long even though npm has it already. The index
address is a setting (`indexUrl`, defaulting to the URL above), so an instance can
be pointed at a pinned commit or at
`https://raw.githubusercontent.com/bangzi-dev/plugins/main/registry.json` to read
through that cache.

The repository is never renamed and `main` is protected.

## License

Apache-2.0.

The package icons under `packages/*/logo.svg` are third-party brand marks and
are not Apache-2.0: the Telegram, MySQL, PostgreSQL, MongoDB and Redis marks
come from [Simple Icons](https://simpleicons.org/) (CC0), with each brand's
colour baked into the path, and the DingTalk mark comes from
[Ant Design Icons](https://ant-design-x.antgroup.com/) (MIT) in DingTalk's
`#0089FF`. Every mark stays the trademark of its owner and is used here only to
identify the service a plugin talks to. Five packages — `bark`, `feishu`,
`resend`, `serverchan`, `wecom` — ship no icon because no open-licensed mark for
them was found; the console shows a kind glyph instead.
