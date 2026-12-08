# MongoDB Check

Probes a MongoDB server over the OP_MSG wire protocol on a single TCP
connection: `hello` handshake, optional SCRAM-SHA-256 authentication, then a
`ping` command.

## ⚠️ Use a restricted user

**The plugin can send any command on the connection it authenticates.** The
sandbox controls which hosts it may reach and which configuration it may read —
it cannot tell a `ping` from a `dropDatabase`. Create a dedicated user that can
do nothing else:

```javascript
db.getSiblingDB("admin").createUser({
  user: "bangzi",
  pwd: "a-long-random-password",
  roles: [{ role: "clusterMonitor", db: "admin" }],
});
```

`clusterMonitor` is enough for `hello` and `ping`; it grants no write access to
your data.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Username | no | Leave empty for an unauthenticated deployment. A server started with `--auth` still answers `hello` and `ping` to a stranger, so an empty username reports up as **unauthenticated** rather than looking like a working account |
| Password | no | Required when a username is set |
| Authentication database | no | Defaults to `admin` |
| Ping database | no | Database the `ping` runs against, defaults to `admin` |
| Use TLS | no | Required by MongoDB Atlas; the host terminates TLS |

The monitor **target** is `host:port` (port defaults to 27017).

## Protocol support

| Feature | Status |
|---|---|
| OP_MSG (opcode 2013) | Fully supported — this is the only protocol MongoDB 3.6+ servers speak |
| `hello` handshake | Fully supported |
| `ping` | Fully supported |
| SCRAM-SHA-256 | Fully supported, including PBKDF2 (built from repeated `host.crypto.hmacSha256`) and verification of the server signature |
| SCRAM-SHA-1 | **Not supported.** It needs MD5, which the host does not expose and which is not worth reimplementing for a legacy mechanism — create the user with `mechanisms: ["SCRAM-SHA-256"]` |
| X.509, GSSAPI, AWS IAM, MONGODB-OIDC | Not supported |
| MongoDB wire compression, OP_QUERY | Not used |

SCRAM runs one HMAC per PBKDF2 iteration (4096 by default), i.e. a few thousand
host calls per check. A server asking for more than 100000 iterations is
rejected rather than stalling the worker.

## Notes

- The SASL username is escaped per RFC 5802; the password is used as-is, so a
  password containing non-ASCII characters should be ASCII-only to avoid
  SASLprep differences.
- One connection per check; the host enforces a single session, a byte cap and
  a deadline, and closes it when the check returns.
- `permissions.network` is empty on purpose: the plugin dials the target you
  configured, it does not call any fixed third-party host.

## Development

`index.js` is generated from `plugin.ts` by `bun run build check-mongodb` and is not
committed, and `check.test.js` loads that artifact — so build before
`bun test check-mongodb`.
