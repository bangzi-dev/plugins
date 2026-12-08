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

## Workflow

1. Write the plugin: `package.json`, `manifest.json`, `index.js`, `README.md`.
2. Run `bunx bangzi-plugin-validate packages/<id>` (or `bun run validate` from the
   repo root) — this is the same check CI runs.
3. Unit-test `index.js` against `mock-host.js` with `bun test`.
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

const { plugin } = loadPlugin('packages/dingtalk', host);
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

## validate.js

```
bunx bangzi-plugin-validate --all
bunx bangzi-plugin-validate packages/dingtalk packages/feishu
```

It checks:

- manifest field rules (`id`, `name`, `version`, `hostApiVersion`, `kind`,
  `description`, `entry`, `permissions.network`, `configSchema`, `timeoutMs`,
  `icon`)
- `hostApiVersion` accepts host API `1.1.0`
- `package.json` version equals manifest version, official scope naming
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

Exit code is `1` when any package has an error.
