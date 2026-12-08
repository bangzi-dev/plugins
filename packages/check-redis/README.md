# Redis Check

Probes a Redis server over RESP2 on a single TCP connection.

## ⚠️ Use a restricted user

**The plugin can send any Redis command on the connection it authenticates.**
The sandbox controls which hosts it may reach and which configuration it may
read — it cannot tell a `GET` from a `FLUSHALL`. Create a dedicated ACL user
with only the commands you need:

```
ACL SETUSER bangzi on >a-long-random-password ~health:* +ping +get +select
```

## Modes

| Mode | What happens |
|---|---|
| `ping` (default) | Authenticates, then runs `PING` and expects `PONG` |
| `assert` | Runs your command and compares the rendered reply with **Expected reply** |

## Configuration

| Field | Required | Notes |
|---|---|---|
| ACL username | no | Leave empty for the legacy password-only `AUTH` |
| Password | no | Sent as `AUTH [user] pass` |
| Database index | no | Sent as `SELECT n` after authentication |
| TLS | no | `off` (default), `required`, `verify-ca`, `verify-full` |
| TLS CA certificate | for `verify-*` | PEM bundle the server certificate must build to; replaces the system trust store |
| TLS server name | no | The identity the certificate is checked against; defaults to the target host |
| Mode | no | `ping` or `assert` |
| Assertion command | in `assert` mode | Space-separated, e.g. `GET health:status` |
| Expected reply | no | Compared against the reply rendered as text |

The monitor **target** is `host:port` (port defaults to 6379).

Replies are rendered as text before comparison: status and bulk replies are
their string, integers are their decimal form, a nil reply is the empty string
and an array is its items joined with `,`. Bulk replies above 64 KiB and arrays
with more than 1000 items are rejected so a check cannot flood the worker.

## Protocol support

- RESP2 only. The plugin never sends `HELLO 3`, so a Redis 6+ server answers in
  RESP2 — which is exactly what the parser implements.
- Errors (`-ERR ...`, `-WRONGPASS ...`, `-NOAUTH ...`) are turned into a failed
  check with the server's own message.
- A `tls://` listener is reached by dialling plaintext and upgrading before the
  first RESP byte, which is where `tlsRootCert` and `tlsServerName` live: the
  host takes those options on the upgrade call, not on connect. Nothing is on
  the wire when the upgrade happens, so the client still speaks first, and
  `AUTH` runs inside the encrypted record layer. Needs bangzi 1.2; on an older
  host the check fails and names the field to turn off.
- `verify-ca` behaves as `verify-full`, as in `check-mysql`: the host always
  checks the name it verifies against, so a certificate whose names do not cover
  the target fails rather than passing on the chain alone.

## Notes

- One connection per check; the host enforces a single session, a byte cap and
  a deadline, and closes it when the check returns.
- `permissions.network` is empty on purpose: the plugin dials the target you
  configured, it does not call any fixed third-party host.

## Development

`index.js` is generated from `plugin.ts` by `bun run build check-redis` and is not
committed, and `check.test.js` loads that artifact — so build before
`bun test check-redis`.
