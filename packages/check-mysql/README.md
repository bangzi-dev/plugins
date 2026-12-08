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
| Use TLS | no | The host terminates TLS; the plugin sees a plaintext stream |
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
| `caching_sha2_password`, full auth | **Degraded.** Full authentication requires the password to be RSA-encrypted with the server's public key, and the sandbox has no asymmetric crypto. When the server asks for it, the check reports `ok` with a `degraded:` message: the handshake reached the server and it is listening, but no query was run. |
| `sha256_password`, `auth_socket`, MariaDB GSSAPI | Not supported — the check fails with the plugin name in the message |

Tip for the degraded case: on MySQL 8, connecting twice usually warms the
server's cache so the second check takes the fast path.

## Notes

- One connection per check; the host enforces a single session, a byte cap and
  a deadline, and closes it when the check returns.
- The plugin never sends `CLIENT_MULTI_STATEMENTS`, `CLIENT_LOCAL_FILES` or
  `CLIENT_CONNECT_ATTRS`.
- `permissions.network` is empty on purpose: the plugin dials the target you
  configured, it does not call any fixed third-party host.

## Development

`index.js` is generated from `plugin.js` by `bun run build check-mysql` and is not
committed, and `check.test.js` loads that artifact — so build before
`bun test check-mysql`.
