---
name: plugin-release
description: Cut a release of one or more bangzi plugins — version bumps, the gate set, the plugin-<id>/v<version> path tags, watching the "Publish plugin" GitHub runs, verifying that npm has the version, and releasing registry.json. Use when the user asks to publish, tag, push a release, ship or roll out a new plugin version, release a batch under packages/, first-publish a brand-new package that has never been on npm (manual first publish, OTP batch, npm trust setup), or asks why the marketplace shows an older version than the manifest on disk, even if they don't name the publish workflow.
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

Per package, these places must agree:

| place | field |
| --- | --- |
| `packages/<id>/package.json` | `version` |
| `packages/<id>/manifest.json` | `version` — identical to the one above |
| `registry.json` | that plugin's `version`, entries sorted by `id` |
| `packages/<id>/CHANGELOG.md` | `[Unreleased]` turned into `## [<version>] - YYYY-MM-DD`, newest first |
| tag | `plugin-<id>/v<version>` |

Pick the new number against what npm already has, and stay strictly above it —
`npm view @bangzi-dev/plugin-<id> version`. Semver by what changed: a label or
description table is a minor, a wire-format fix is a patch, anything that needs
a newer host API is major. `hostApiVersion` does not move for label-only work: a
localized string is not a capability.

## Naming

An official package's id is `<kind>-<slug>` (`notifier-<brand>`,
`check-<target>`, `theme-<style>`), and one string serves as the directory
under `packages/`, `manifest.id`, the registry `id` and the npm name
`@bangzi-dev/plugin-<id>`. The slug is the service's official name
lowercased with spaces and camelCase removed; a platform brand appends its
channel (`notifier-aliyun-sms`), a brandless protocol lends its name
(`notifier-smtp`). No author, version or `bangzi` in the id. `validate` and
`tests/registry.test.js` enforce the prefix and the official npm name in CI
— fix a naming failure before tagging, because renaming after publish means
a new npm name and unpublishing the old one. The full convention, including
the display-name (`manifest.name`) shapes, is in the README's Plugins
section.

## Gates

From the repository root, all of them, before any tag exists:

```bash
bun install
bun run build && bun run validate && bun run check:types
bun run check:registry && bun run check:changelog && bun run check:pack && bun test
git diff --stat bun.lock   # pinned to bun 1.4.5, so a clean install changes nothing
```

The changelog gate (`check:changelog`) requires the topmost release section to be the
version being shipped; on a PR, `--changed <base>` additionally fails when a version moved
without its `CHANGELOG.md` changing in the same diff. The publish workflow re-checks the
tagged package.

`check:pack` is the one that saves a release at publish time — it audits the
tarball against the file list the host accepts, which is exactly the step the
workflow repeats after npm would already have the bad artifact.

## Tags

The tag must point at the commit carrying the bumps; the workflow's "Verify the
tag version matches package.json and manifest.json" reads them off that commit.
Lowercase ids and full semver, one package per tag.

For a batch, **one tag per push**. Several refs in a single `git push` arrive as
one push event that matches no tag filter, so nothing runs and nothing reports an
error — the tags sit on the remote looking released while npm stays empty:

```bash
git push origin plugin-notifier-bark/v1.1.0      # the pilot: confirms trusted publishing is still live
git push origin plugin-notifier-feishu/v1.1.0
git push origin plugin-notifier-wecom/v1.1.0
```

When a batch was already pushed in one command and produced no runs, the tags
exist so pushing them again is a no-op; delete and re-push each one to get the
event:

```bash
git push origin --delete plugin-notifier-wecom/v1.1.0 && git push origin plugin-notifier-wecom/v1.1.0
```

A trusted-publisher configuration expires if nothing publishes from it within
two days, so a batch released after a quiet stretch is worth piloting.

## First publish of a brand-new package

A package npm has never seen has no settings page to attach a trusted
publisher to, so its **first version is published by hand** by a logged-in
owner, trusted publishing is configured afterwards, and a workflow publish
within two days validates the configuration (an unused configuration
expires; recreate it). The batch mechanics — prepare everything slow
before the OTP exists, spend one OTP on the publish loop, then pin —
live in the `plugin-local-test` skill's
`scripts/first-publish.js` (`--prepare` / `--publish` / `--pin`); the
runbook and traps are in that skill's "First-publish bootstrap" section.
The short version:

1. `npm login --registry=https://registry.npmjs.org` (browser + 2FA). A
   mirror-configured `~/.npmrc` cannot publish to the real registry and
   its trust endpoints 404 — always pass the official registry explicitly.
2. `--prepare`, then `--publish` with one fresh OTP for the whole batch
   (the script skips anything already on npm, so an `EOTP` stop resumes
   cleanly). Seven packages landed inside a single OTP window in
   practice, ~3–5s each.
3. `--pin`, retrying through the read-side propagation lag (a green
   publish answers 404 for minutes; the publish output, not `npm view`,
   is the ground truth in that window), then commit the pins.
4. `npm trust github @bangzi-dev/plugin-<id> --repository bangzi-dev/plugins
   --file publish.yml --allow-publish` per package (official registry).
5. Cut the next patch version through the normal tag flow within two
   days so the configuration validates — rerunning the manually
   published version's tag proves nothing (`cannot publish over`).

Check whether a package needs this at all with
`curl -s https://registry.npmjs.org/@bangzi-dev%2Fplugin-<id>` (404 =
never published), not by trusting the manifest version — a package can
sit merged-but-unpublished indefinitely (`notifier-smtp` did, alongside
the six notifiers whose first publish is documented in the
`plugin-local-test` skill).

## Watching the runs

Steps run in this order, which tells you where a failure lives: Resolve the
package from the tag → Install → Type-check the plugin sources → Build the
plugin bundles → Validate the changed package → Verify the tag version → Test →
Check the tarball against the host file whitelist → Publish to npm.

`gh run list --json` has no `headTag` field in current gh, and a query on a
missing field fails quietly into an empty result — select `head_branch`, which
carries the tag name for a tag event:

```bash
gh api "repos/bangzi-dev/plugins/actions/runs?per_page=40" \
  --jq '.workflow_runs[] | select(.name=="Publish plugin") | "\(.head_branch)\t\(.status)\t\(.conclusion // "-")"'
gh run view <id> --log-failed
```

Count the runs against the tags first: a green list with fewer runs than tags is
the batch-push problem above, not a fast pipeline. A whole job really can finish
in ~15s for a notifier, so a quick success is not a skipped job — read the step
conclusions before doubting it.

Run `gh` from inside this repository. From a scratch directory it fails to
determine the base repo and prints nothing at all, which reads exactly like a run
with an empty log — the single most confusing way to lose an afternoon here.

## Confirming npm has it

The registry's read side lags a publish by minutes, and it lags on the version
document as much as on `latest`, so a fresh release answers 404 to both:

```bash
curl -s "https://registry.npmjs.org/@bangzi-dev%2Fplugin-notifier-bark/1.1.0" | jq .version
```

Treat a 404 right after a green run as cache lag, and settle the question with the
run log, which is not cached:

```bash
gh run view <id> --log | grep -E "npm notice (name|version)|^\+ @bangzi"
```

Corollary: a rerun that dies on `You cannot publish over the previously published
versions: <x>` is confirmation that `<x>` shipped the first time. Do not "fix" it.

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
curl -s https://cdn.jsdelivr.net/gh/bangzi-dev/plugins@<main-sha>/registry.json | jq '.plugins[] | {id, version}'
curl -s https://raw.githubusercontent.com/bangzi-dev/plugins/main/registry.json | jq '.plugins[] | {id, version}'
```

The three answers separate the remaining cases. raw is never cached, so it says
whether `main` actually carries the bump. A commit-pinned jsDelivr URL is the file
itself, and it goes fresh as soon as anyone asks for that commit — while the
`@main` **alias** is a branch-to-commit mapping jsDelivr holds for up to twelve
hours (`s-maxage=43200`). The `Purge index cache` workflow clears that alias
whenever a push to `main` changes `registry.json`, so a stale `@main` now
usually means the purge run failed or was throttled — rerun it (it also takes
`workflow_dispatch`) before writing the lag off as cache. Either way the
release is fully out and only the alias is waiting: nothing to fix in the
release itself, and an instance whose
`indexUrl` setting points at raw GitHub or a pinned commit already shows the new
versions.

Expect the console to agree within that window rather than immediately, and say so
when reporting a release as done.

## Triage

| symptom | what it actually means |
| --- | --- |
| `Publish to npm` fails with an auth/OIDC error | the trusted publisher expired (two idle days) or names a different workflow file; revoke and recreate — a created one cannot be edited |
| `Verify the tag version` red | tag and commit disagree; re-tag the right commit and delete the stray tag |
| `Check the tarball against the host file whitelist` red | `files` in `package.json` ships something the host rejects, or omits `manifest.json`/`index.js` |
| `Validate the changed package` red | manifest shape or the network-coverage check; fix forward, the tag is harmless since nothing published |
| a rerun says `cannot publish over` | already live |
| tags on the remote, runs missing | they went up in one `git push`; delete and re-push each |
| green run, npm still 404 | read lag — check the publish notice in the log |
| green run, no `registry: pin …` commit on main | the pin step raced npm's read-side propagation and no-oped (`wait … is not published yet`, then "already pins"); once `npm view` answers, pin manually with `bun run registry:pin <id>` and land it by PR — until then the entry pairs the new version with the *previous* version's hash and installs refuse it |
| run list shows nothing | you are not in the repository directory |

The repository has no Actions secrets by design, so nothing here is fixed by
adding a token.
