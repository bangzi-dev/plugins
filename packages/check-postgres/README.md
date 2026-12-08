# PostgreSQL Check

Probes a PostgreSQL server by speaking the version 3 frontend/backend protocol
over a single TCP connection: startup message, authentication, then one query
with the simple query protocol.

## ⚠️ Use a read-only role

**The plugin can send any SQL statement on the connection it authenticates.**
The sandbox controls which hosts it may reach and which configuration it may
read — it cannot tell a `SELECT` from a `DROP TABLE`. Always create a dedicated
monitoring role:

```sql
CREATE ROLE bangzi LOGIN PASSWORD 'a-long-random-password';
GRANT CONNECT ON DATABASE app TO bangzi;
GRANT USAGE ON SCHEMA public TO bangzi;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO bangzi;
```

Anything you put in **Assertion query** runs as that role, so keep it read-only
too.

## Modes

| Mode | What happens |
|---|---|
| `liveness` (default) | Authenticates and runs `SELECT 1` |
| `assert` | Runs your SQL and compares one column of the first row against the expected value |

Results must stay bounded: the check **fails** if the query returns more than
**Row limit** rows (default 10, maximum 1000). Use aggregates
(`COUNT(*)`, `MAX(updated_at)`) or a `LIMIT`.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Username | yes | Read-only monitoring role |
| Password | no | Required unless the server uses `trust` |
| Database | no | Defaults to `postgres` |
| TLS | no | `off` (default), `require`, `verify-ca`, `verify-full`. Negotiated in band: the plugin sends PostgreSQL's SSLRequest, the server answers one byte, and the host then wraps that socket. Unlike libpq there is no `prefer` — with TLS asked for, a refusal fails the check |
| TLS CA certificate | for `verify-*` | PEM the server certificate must build to; replaces the system trust store, so a private CA needs no install on the monitoring host. If the one-line field eats your line breaks, write them as `\n` |
| TLS server name | no | The identity the certificate is checked against; defaults to the target host |
| Mode | no | `liveness` or `assert` |
| Assertion query | in `assert` mode | Bounded SQL |
| Expected column | no | Column name or zero-based index, default `0` |
| Comparison | no | `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `contains`, `notEmpty`, `empty` |
| Expected value | no | Compared as text, or numerically for `gt`/`gte`/`lt`/`lte` |
| Row limit | no | Default 10, maximum 1000 |

The monitor **target** is `host:port` (port defaults to 5432).

## Authentication support

| Method | Status |
|---|---|
| `trust` (no exchange) | Fully supported |
| Cleartext password | Fully supported |
| MD5 password | Fully supported — the digest comes from `host.crypto.md5` |
| SCRAM-SHA-256 | Fully supported, including PBKDF2 (built from repeated `host.crypto.hmacSha256`), a `host.crypto.randomBytes` client nonce, and verification of the server signature |
| SCRAM-SHA-1, GSSAPI, SSPI | Not supported — the check fails with the method code in the message |

SCRAM runs one HMAC per PBKDF2 iteration (4096 by default), i.e. a few thousand
host calls per check. That is well inside the check budget, but a server asking
for more than 100000 iterations is rejected rather than stalling the worker.

## Notes

- One connection per check; the host enforces a single session, a byte cap and
  a deadline, and closes it when the check returns.
- `permissions.network` is empty on purpose: the plugin dials the target you
  configured, it does not call any fixed third-party host.

## Development

`index.js` is generated from `plugin.ts` by `bun run build check-postgres` and is not
committed, and `check.test.js` loads that artifact — so build before
`bun test check-postgres`.
