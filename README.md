# Bangzi plugins

Official plugin monorepo for [Bangzi](https://github.com/bangzi-dev/bangzi), a
lightweight self-hosted uptime monitor.

- `registry.json` — the catalogue every installed Bangzi instance reads. **This
  file is on the hot path: keep it sorted by `id` and never rewrite history of
  unrelated entries.**
- `packages/` — one directory per official plugin, published to npm as
  `@bangzi-dev/plugin-<id>`.
- `devkit/` — host type declarations, a Node-compatible host mock and a
  manifest validator.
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
| `email` | notifier | Email through an HTTP mail API (Resend by default) |
| `check-mysql` | check | MySQL / MariaDB: handshake, auth, query, assertion |
| `check-postgres` | check | PostgreSQL: startup, MD5 / SCRAM-SHA-256, simple query |
| `check-redis` | check | Redis: RESP, AUTH, PING, assertion command |
| `check-mongodb` | check | MongoDB: OP_MSG, hello, SCRAM-SHA-256, ping |
| `theme-terminal` | theme | Green-on-black terminal status page |
| `theme-paper` | theme | Light editorial status page |
| `theme-aurora` | theme | Dark aurora gradient status page |

## The plugin contract in one minute

A plugin package is exactly four files — `package.json`, `manifest.json`,
`index.js`, `README.md` — with **zero runtime dependencies**. `index.js` is
CommonJS and runs inside a sandboxed **goja** runtime: no `require`, no
`setTimeout`, no `async`/`await`, no `fetch`, no `Buffer`, no `process`. The
only capability is the `host.*` object, and the host enforces the manifest
permissions on every call.

```js
module.exports = {
  notify: function (event, config) { /* ... */ },
  test: function (config) { /* ... */ },
};
```

Check plugins export `check(ctx)` and return `{ok, latencyMs, message}`; themes
ship assets only (no JS, no entry, no permissions).

## Working on this repository

```bash
bun install
bun run validate        # manifest, files whitelist, zero deps, network coverage
bun run check:registry  # registry.json vs packages on disk
bun test                # notifiers against the mock host, checks against fake servers
```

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

To contribute an **official** plugin, add a package under `packages/`, register
it in `registry.json` with `source: "official"`, and make sure
`bun run validate` and `bun test` pass.

## Publishing an official plugin

1. Bump `version` in **both** `packages/<id>/package.json` and
   `packages/<id>/manifest.json` — they must be identical.
2. Update the matching `registry.json` entry (same version).
3. Push the path tag `plugin-<id>/v<version>`, for example:

   ```bash
   git tag plugin-dingtalk/v1.1.0 && git push origin plugin-dingtalk/v1.1.0
   ```

   The `Publish plugin` workflow validates that one package, checks the tag
   version against `package.json` and `manifest.json`, runs the tests and
   publishes it to npm with `NPM_TOKEN`.

The repository is never renamed and `main` is protected: `registry.json` is
fetched by every installed instance, usually through
`https://cdn.jsdelivr.net/gh/bangzi-dev/plugins@main/registry.json`.

## License

Apache-2.0.
