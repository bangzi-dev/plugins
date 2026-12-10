# Resend

Sends Bangzi up/down notifications by email through the [Resend](https://resend.com) API.

The plugin shipped as `email`. It is named for the API it speaks, because that
is the only API it can speak: the request body is Resend's shape and the
manifest whitelists `api.resend.com`.

> **This plugin does not speak SMTP.** It delivers mail through a hosted
> **HTTPS mail API** instead. Bangzi plugins run in a sandboxed goja runtime
> with no raw sockets and no TLS upgrade, so an SMTP conversation — in
> particular STARTTLS, which every modern mail server requires — cannot be
> implemented: `host.net.connect` can open a plaintext connection but cannot
> negotiate TLS mid-session. An HTTP mail API is the only way to send mail from
> the sandbox, and it also avoids your monitoring host becoming an open relay.

## Setup

1. Create an account at <https://resend.com> and an API key.
2. Verify the sending domain, then use a `from` address on that domain.
3. Paste the API key, the `from` address and the recipients into the plugin
   configuration.

## Configuration

| Field | Required | Notes |
|---|---|---|
| API key | yes | Sent as `Authorization: Bearer <key>` |
| From address | yes | Must be a verified sender on your Resend account |
| To addresses | yes | Comma-separated list |
| API endpoint | no | Defaults to `https://api.resend.com/emails` |
| Subject override | no | Replaces the generated subject line |

## Notes

- The request body is the Resend shape: `{from, to: [...], subject, text}`.
- The endpoint is configurable, but the host only allows the hosts declared in
  the manifest — today that is `api.resend.com`. Another provider means a new
  plugin, not a setting: it needs a wider whitelist and, if its JSON differs, a
  different body. Open an issue or a PR on this repository.
- Only plain-text mail is sent; no HTML template is involved.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
