# @bangzi-dev/devkit

Plugin development kit for Bangzi.

> **The real plugin runtime is [goja](https://github.com/dop251/goja), not Node.**
> A plugin runs in a sandboxed goja runtime inside a worker subprocess: there is
> no event loop, no module loader, no `require`, no `setTimeout`, no `fetch`, no
> `Buffer`, no `process`. The only capabilities available are the `host.*`
> calls declared in the manifest. This kit lets you unit-test that logic in
> Node/Bun first — it is a mock, not a second runtime.

## Contents

| File | Purpose |
|---|---|
| `host.d.ts` | TypeScript declarations for `host.*`, the notifier/check entry contracts and the event object |
| `mock-host.js` | Node-compatible mock of `host.*`: in-memory config/KV, recording HTTP layer with scripted responses, real crypto, fake TCP/UDP servers |
| `validate.js` | CLI that validates a plugin directory before you publish it |
| `i18n.js` | the optional `manifest.i18n` table: locale lookup, the fallback rules, and the checks `validate.js` and `check-registry.js` share |
| `fake-servers.js` | In-process protocol doubles for check plugins: PostgreSQL, MySQL, MongoDB and Redis servers plus the server half of SCRAM-SHA-256 |
| `../runtime/index.ts` | the shared byte/socket/SCRAM/assertion helpers a check plugin builds against |
| `../scripts/build.js` | bundles a package's `plugin.ts` into its `index.js` and renders its `manifest.json` from the declarations |
| `../scripts/generate-registry.js` | renders `registry.json`'s official entries from the same declarations (integrity pins are carried forward; the publish bot re-pins from npm) |

## Workflow

1. Write the plugin: `package.json`, `plugin.json` (the host-facing declaration),
   `README.md`, and `plugin.ts`. `manifest.json` is not
   authored — `bun run build` renders it from the declaration, exactly like the
   entry. TypeScript is the only source language — a notifier that needs no helpers is
   generated exactly like a check plugin that inlines the
   [shared runtime](#shared-runtime) — and `bun run build` bundles the source into
   the entry, which `bun run check:types` has already read:

   ```bash
   bun run build check-mysql   # packages/check-mysql/plugin.ts -> index.js
   ```

2. Run `bunx bangzi-plugin-validate packages/<id>` (or `bun run validate` from the
   repo root) — this is the same check CI runs. It reads the **built entry**, so
   build first. Then `bun run check:pack` confirms the tarball carries nothing the
   host would refuse at install; run without a package name it also audits this
   repository's own published member and the private ones.
3. Unit-test the built `index.js` against `mock-host.js` with `bun test`; a check
   plugin pairs it with `fake-servers.js`. Tests live beside the package they cover
   (`packages/<id>/check.test.js`), so `bun test <id>` from the repo root runs one
   plugin's suite.
4. Load the plugin into a real Bangzi instance and use the channel's "send
   test" button.

## Using the mock

```js
const { createMockHost, loadPlugin } = require('@bangzi-dev/devkit/mock-host');

const host = createMockHost({
  now: () => 1700000000000,               // freeze the clock for signing tests
  network: ['oapi.dingtalk.com'],          // enforce the manifest whitelist
  http: { responses: [{ status: 200, body: '{"errcode":0}' }] },
  config: { accessToken: 'abc' },
});

const { plugin } = loadPlugin('packages/notifier-dingtalk', host);
plugin.notify(event, { accessToken: 'abc', secret: 's' });

console.log(host.mock.requests); // [{ method, url, headers, body, timeoutMs }]
```

`host.mock` holds the recorded side effects: `requests`, `logs`, `sleeps`,
`connections`, `datagrams` and the raw `kv` map.

### HTTP

`options.http.handler(request)` wins if given; otherwise responses are consumed
from `options.http.responses` in order, and `options.http.fallback` is used once
the list is empty. A response is `{status, body, headers}` or a function of the
request. If `options.network` (or `options.http.network`) is set, any request to
a host outside the whitelist throws exactly like the real host does.

### TCP

`options.net.routes['host:port']` receives a controller:

```js
const host = createMockHost({
  net: {
    routes: {
      '127.0.0.1:3306': (ctl) => {
        ctl.push(greetingBytes);          // bytes the plugin will read
        ctl.onWrite((buf) => ctl.push(replyFor(buf)));
      },
    },
  },
});
```

The mock never blocks: `read()` returns queued bytes, and an empty queue reads
as EOF (`null`). A fake server therefore has to push a whole response at once.

### Fake protocol servers

`fake-servers.js` returns each builder as a `net.routes` handler, so a check
plugin talks to real bytes over a local socket:

```js
const servers = require('@bangzi-dev/devkit/fake-servers');

const host = createMockHost({
  net: {
    routes: { '127.0.0.1:5432': servers.pgServer({ auth: 'scram', password: 's3cret' }) },
  },
});
```

The options pick the behaviour under test instead of standing up a server: `auth`
(`trust`, `md5`, `cleartext`, `scram`), `columns` and `rows` for the result set,
`badPassword` or `denyAuth` for the failure path, `paramStatusCount` for how
chatty the burst after `AuthenticationOk` is.

A double states a claim about the wire format, and a claim copied from the plugin
under test proves nothing: the PostgreSQL double once sent one `ParameterStatus`
because the plugin assumed one was all there is, and the two agreed right past a
real server that sends a dozen. The MongoDB double answered `done: true` on the
`saslContinue` that carried the client-final, which is the frame the plugin was
already reading, and both of them missed that a real mongod closes the
conversation on one more exchange and sends `v=` only on the first. Where this
file and a running server disagree, the server is right.

### Crypto byte semantics

`host.crypto.*` treats its input as a **byte string**: one UTF-16 code unit per
byte, which is what protocol code needs in order to hash or sign arbitrary
binary data — the output of `base64decode` goes straight in. A code unit above
255 has no byte to stand for, so the host refuses the input rather than digesting
bytes the plugin never passed, and the mock refuses it too. Text that should be
hashed as UTF-8 must be encoded first.

`host.crypto.randomBytes(n)` returns `n` bytes (1..1024) from the host
randomness source, base64 by default or hex on request. The sandbox carries no
entropy of its own and `Math.random` is neither unpredictable nor seeded per
process, so a protocol nonce or salt has to come from here.

## Shared runtime

`runtime/` is a workspace package, `@bangzi-dev/plugin-runtime`, holding what every
database check used to repeat: byte and integer codecs, digests, a buffered socket
reader, SCRAM-SHA-256 math, target parsing, and the assertion operators. A check
plugin takes it with `import rt = require('@bangzi-dev/plugin-runtime')` in
`plugin.ts`, and `bun run build` **inlines** it into `index.js`, so the published
package is still the one self-contained file the sandbox loads. The runtime is
private to this repository and is never published. The runtime source publishes
named ESM exports (and declares `"sideEffects": false`), so Bun drops every
helper a given plugin never calls — the check plugins' entries are 13–46%
smaller than when the runtime was one indivisible CommonJS object. A plugin
keeps writing static `rt.xxx` accesses, which Bun hoists onto the named bindings;
a dynamic access (`rt[name]`, spreading `rt`) would pull the whole surface back
in through a `__toCommonJS` shim, which the build audit rejects.

| Group | Helpers |
|---|---|
| bytes | `byteString` `utf8Encode` `utf8Decode` `hexEncode` `hexDecode` `base64Encode` `base64Decode` `xorBytes` `xorCyclic` |
| digests | `hmacBytes` `sha256Bytes` `sha1Bytes` `md5Hex` |
| asymmetric | `rsaEncrypt(publicKeyPem, bytes, hashName)` — RSA-OAEP under a key the peer sent, `hashName` naming the digest the protocol checks |
| integers | `readInt32BE` `readUint32BE` `readInt32LE` `readUint32LE` `readInt64LE` `readDoubleLE` `pushUint32BE` `pushUint32LE` `int32LE` `pushCString` |
| sockets | `createReader(conn, opts)` → `readExact(n)`, retaining at most `opts.maxBufferBytes` of unread bytes (1 MiB default) |
| SCRAM | `parseScram` `pbkdf2Sha256` `escapeSaslName` `scramNonce` `scramFinal` — the math only, since each protocol frames its own messages |
| checks | `parseTarget` `clampTimeoutMs` `compare` `evaluateAssertion` |
| limits | `MAX_MESSAGE_BYTES` `MAX_ROWS_LIMIT` `MAX_SCRAM_ITERATIONS` |

Every helper takes and returns arrays of bytes, and reads `host` as the free
global the sandbox injects — the same two rules an entry source follows.
That puts conditions on the manifest: anything digesting needs `crypto`, the
reader needs `net`, and a helper is only as available as the host that added it —
`host.crypto.randomBytes` came in 1.1, `host.crypto.rsaEncrypt` and
`conn.startTls` in 1.2, and `endpointFields` in 1.3. A package states a range, not a floor it can rely on:
`check-mysql` keeps `^1.0.0` and asks for `startTls` and `rsaEncrypt` at the call
site, so an operator on an older host still gets the handshake check and an
actionable message instead of a plugin that refuses to load. `bun run
check:registry` is narrower than that: it wants the entry's `version` and
`hostApiVersion` to equal the package's `manifest.json` and `package.json`, and
does not compare permissions.

### The build

`scripts/build.js` runs `bun build` (`format: "cjs"`, `target: "browser"`) over
`plugin.ts` and refuses an artifact that breaks the contract: a forbidden token, a
`require(` call, interop machinery, a missing `module.exports`, or a size outside the
host's entry limit. That target and a CommonJS-shaped source are what keep the bundle
plain code — `target: "bun"` injects `require`, `__dirname` and `__filename`, and the
host's `require` is a stub that throws. For a `.ts` file, CommonJS-shaped means
`export =` at the bottom and `import x = require(...)` for what it takes — that
is the shape of a plugin *entry* (and of what it takes in), never of the shared
runtime. The runtime is the one deliberate exception: it publishes named ESM
exports, and Bun hoists the functions and rewrites `rt.parseTarget(...)` to the
hoisted binding, inlining only what the entry references and dropping the rest.
It is a dynamic access (`rt[name]`, `Object.keys(rt)`) that pulls in
`__toCommonJS` and its getters — never a static `rt.xxx` one. The shim rule
refuses that shape, and since
goja executes those helpers it reads as a statement about the source rather than a
sandbox limit — `bun test`, which loads the built entry and calls it, is the proof the
runtime came along. Minification stays off so a crash names the line it died on
(`at check (<eval>:680:24)`, not `at Ee (<eval>:3:8838)`): the host loads one file and
goja never fetches a source map. The bun version is pinned in both workflows, so a
bundle changes when its source changes and not when the runner upgrades, and
`tests/build-freshness.test.js` rebuilds every source and fails if the artifact on
disk disagrees.

## validate.js

```
bunx bangzi-plugin-validate --all
bunx bangzi-plugin-validate packages/notifier-dingtalk packages/notifier-feishu
```

It checks:

- manifest field rules (`id`, `name`, `version`, `hostApiVersion`, `kind`,
  `description`, `entry`, `permissions.network`, `configSchema`, `timeoutMs`,
  `icon`, `i18n`)
- `hostApiVersion` accepts host API `1.3.0`
- `package.json` version equals manifest version, official scope naming
  (`@bangzi-dev/plugin-<id>` exactly — any other `@bangzi-dev/*` name is
  rejected, while a community package under its author's own scope may
  name itself freely)
- `manifest.id` carries its kind as a prefix (`notifier-` / `check-` /
  `theme-`), in lowercase kebab-case
- zero runtime dependencies
- the `files` whitelist (the four plugin files plus one icon, or theme assets)
- a declared `manifest.icon` names an image that stays inside the package, exists
  on disk and is listed in `files` — npm builds the tarball from `files`, so an
  icon missing from it is dropped and the host then refuses the install
- an SVG icon of a notifier or check uses a square `viewBox` (warning) — the
  console crops it into a square tile, so a wide box gives the mark an uneven
  optical size next to the others
- entry file presence, syntax and `module.exports`
- no Node/ESM APIs in the entry file
- `permissions.network` covers every host the entry file references; a request
  host built at runtime needs either a wildcard entry or an explicit host
  allowlist array in the entry file
- the optional `i18n` table: locale tags, the fields a console can localize, an `en`
  key rejected as a fork of the root fields, and a `config` block that only names
  properties still present in `configSchema`

Exit code is `1` when any package has an error.

### Localized text

`i18n.js` is the contract's only executable statement of how a table is read, and
`localize(document, locale)` is what a console implements: per field, the most
specific tag that exists, dropping one subtag at a time (`zh-TW` then `zh` then the
English root fields), and never a sibling region. The host picks the language from
its own setting, so a plugin never asks which one it is rendering.
