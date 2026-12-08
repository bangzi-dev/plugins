# MySQL / MariaDB Check

Probes a MySQL or MariaDB server by speaking the native protocol over a single
TCP connection: it parses the server handshake, authenticates, runs one query
and parses the text result set.

## ⚠️ Use a read-only account

**The plugin can send any SQL statement on the connection it authenticates.**
The sandbox controls which hosts it may reach and which configuration it may
read — it cannot tell a `SELECT` from a `DROP TABLE`. Always create a dedicated
monitoring account with read-only privileges:

```sql
CREATE USER 'bangzi'@'10.%' IDENTIFIED BY 'a-long-random-password';
GRANT SELECT ON app.* TO 'bangzi'@'10.%';
```

Anything you put in **Assertion query** runs as that account, so keep it
read-only too.

## Modes

| Mode | What happens |
|---|---|
| `liveness` (default) | Authenticates and runs `SELECT 1` |
| `assert` | Runs your SQL and compares one column of the first row against the expected value |

Results must stay bounded: the check **fails** if the query returns more than
**Row limit** rows (default 10, maximum 1000). Use aggregates (`COUNT(*)`,
`MAX(updated_at)`) or a `LIMIT`.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Username | yes | Read-only monitoring account |
| Password | no | Empty password is supported |
| Database | no | Sent in the handshake |
| TLS | no | `off` (default), `required`, `verify-ca`, `verify-full`. Negotiated in band, so the plugin writes MySQL's SSLRequest and the host then wraps that same socket |
| TLS CA certificate | for `verify-*` | PEM the server certificate must build to; replaces the system trust store, so a private CA needs no install on the monitoring host. If the one-line field eats your line breaks, write them as `\n` |
| TLS server name | no | The identity the certificate is checked against; defaults to the target host |
| Mode | no | `liveness` or `assert` |
| Assertion query | in `assert` mode | Bounded SQL |
| Expected column | no | Column name or zero-based index, default `0` |
| Comparison | no | `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `contains`, `notEmpty`, `empty` |
| Expected value | no | Compared as text, or numerically for `gt`/`gte`/`lt`/`lte` |
| Row limit | no | Default 10, maximum 1000 |

The monitor **target** is `host:port` (port defaults to 3306).

## Authentication support

| Plugin | Status |
|---|---|
| `mysql_native_password` | Fully supported (SHA-1 scramble) |
| `caching_sha2_password`, fast path | Fully supported — this is what a warm MySQL 8 server asks for |
| `caching_sha2_password`, full auth | Fully supported. Over TLS the password goes out NUL-terminated and cleartext; on a plaintext connection the plugin asks the server for its RSA public key, masks the password with the handshake salt and sends it RSA-OAEP/SHA-1 — the same exchange `mysql` performs. Needs bangzi 1.2 for `host.crypto.rsaEncrypt`; an older host fails the check with that named instead of loading a plugin it cannot run |
| `sha256_password`, `auth_socket`, MariaDB GSSAPI | Not supported — the check fails with the plugin name in the message |

A cache miss is what triggers full authentication, so a first check after a server
restart takes that path once and the next one hits the fast path. A server started
without a key pair (`--sha256-auto-generated-server-key-pair=OFF`) has no RSA key
to hand out: reach it over TLS with `tlsMode: "required"` instead.

## Notes

- One connection per check; the host enforces a single session, a byte cap and
  a deadline, and closes it when the check returns.
- The plugin never sends `CLIENT_MULTI_STATEMENTS`, `CLIENT_LOCAL_FILES` or
  `CLIENT_CONNECT_ATTRS`.
- `permissions.network` is empty on purpose: the plugin dials the target you
  configured, it does not call any fixed third-party host.

## Development

`index.js` is generated from `plugin.ts` by `bun run build check-mysql` and is not
committed, and `check.test.js` loads that artifact — so build before
`bun test check-mysql`.
