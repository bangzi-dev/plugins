---
name: plugin-release
description: Cut a release of one or more bangzi plugins — version bumps, the gate set, the plugin-<id>/v<version> path tags, watching the "Publish plugin" GitHub runs, verifying that npm has the version, and releasing registry.json. Use when the user asks to publish, tag, push a release, ship or roll out a new plugin version, release a batch under packages/, or asks why the marketplace shows an older version than the manifest on disk, even if they don't name the publish workflow.
---

# Releasing bangzi plugins

Everything here follows from one fact: `registry.json` on `main` is the market
index every running instance fetches, while npm is where the bytes live. A
version the index advertises and npm does not have shows up in the console as an
install that fails, so the order is always **bump → gates → tags → npm confirms →
`main`**.

The contract itself — the manifest fields, the OIDC setup, why Node 24 — is in
`README.md`, "Publishing an official plugin". Read that for the rules; read this
for the sequence and the traps.

## What a release touches

Per package, four places must agree:

| place | field |
| --- | --- |
| `packages/<id>/package.json` | `version` |
| `packages/<id>/manifest.json` | `version` — identical to the one above |
| `registry.json` | that plugin's `version`, entries sorted by `id` |
| tag | `plugin-<id>/v<version>` |

Pick the new number against what npm already has, and stay strictly above it —
`npm view @bangzi-dev/plugin-<id> version`. Semver by what changed: a label or
description table is a minor, a wire-format fix is a patch, anything that needs
a newer host API is major. `hostApiVersion` does not move for label-only work: a
localized string is not a capability.

## Gates

From the repository root, all of them, before any tag exists:

```bash
bun install
bun run build && bun run validate && bun run check:types
bun run check:registry && bun run check:pack && bun test
git diff --stat bun.lock   # pinned to bun 1.4.5, so a clean install changes nothing
```

`check:pack` is the one that saves a release at publish time — it audits the
tarball against the file list the host accepts, which is exactly the step the
workflow repeats after npm would already have the bad artifact.

## Tags

The tag must point at the commit carrying the bumps; the workflow's "Verify the
tag version matches package.json and manifest.json" reads them off that commit.
Lowercase ids and full semver, one package per tag.

For a batch, let the first tag prove the pipeline before the rest fire:

```bash
git push origin plugin-bark/v1.1.0    # one run, confirms trusted publishing is still live
git push origin plugin-feishu/v1.1.0 plugin-wecom/v1.1.0 …
```

A trusted-publisher configuration expires if nothing publishes from it within
two days, so a batch released after a quiet stretch is worth piloting.

## Watching the runs

Steps run in this order, which tells you where a failure lives: Resolve the
package from the tag → Install → Type-check the plugin sources → Build the
plugin bundles → Validate the changed package → Verify the tag version → Test →
Check the tarball against the host file whitelist → Publish to npm.

```bash
gh run list --workflow "Publish plugin" --limit 40 --json headTag,status,conclusion
gh run view <id> --log-failed
```

Run `gh` from inside this repository. From a scratch directory it fails to
determine the base repo and prints nothing at all, which reads exactly like a run
with an empty log — the single most confusing way to lose an afternoon here.

## Confirming npm has it

Query the version document, never the packument's `latest`:

```bash
curl -s "https://registry.npmjs.org/@bangzi-dev%2Fplugin-bark/1.1.0" | jq .version
```

`latest` comes off a cache that lags minutes behind a publish, so a package that
is definitely live reads as missing. Corollary: a rerun that dies on `You cannot
publish over the previously published versions: <x>` is confirmation that `<x>`
shipped the first time. Do not "fix" it — delete the rerun from your mental model
and go verify with the command above.

## Releasing the index

Once every version reads back, `git push origin main` so `registry.json` goes
live. Until then the tags are pushed and npm has the packages, and nothing the
market shows is a lie.

A market page still on an old version after that is the jsDelivr cache on
`@main/registry.json`: the host refetches the index on every browse, so nothing
on its side needs to expire. Check the served document before suspecting the
host, and remember the raw-GitHub fallback only fires when jsDelivr fails to
answer, not when it answers stale:

```bash
curl -s https://cdn.jsdelivr.net/gh/bangzi-dev/plugins@main/registry.json | jq '.plugins[] | {id, version}'
```

## Triage

| symptom | what it actually means |
| --- | --- |
| `Publish to npm` fails with an auth/OIDC error | the trusted publisher expired (two idle days) or names a different workflow file; revoke and recreate — a created one cannot be edited |
| `Verify the tag version` red | tag and commit disagree; re-tag the right commit and delete the stray tag |
| `Check the tarball against the host file whitelist` red | `files` in `package.json` ships something the host rejects, or omits `manifest.json`/`index.js` |
| `Validate the changed package` red | manifest shape or the network-coverage check; fix forward, the tag is harmless since nothing published |
| a rerun says `cannot publish over` | already live |
| run list shows nothing | you are not in the repository directory |

The repository has no Actions secrets by design, so nothing here is fixed by
adding a token.
