# Discord Webhook

Sends Bangzi up/down notifications to a Discord channel through an
[incoming webhook](https://discord.com/developers/docs/resources/webhook),
as a single coloured embed (red for down, green for recovered).

## Setup

1. Open the Discord channel you want alerts in.
2. **Edit Channel → Integrations → Webhooks → New Webhook** and copy its URL.
3. Paste the URL into the plugin configuration.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Webhook URL | yes | `https://discord.com/api/webhooks/<id>/<token>`; a trailing `?wait=true` is accepted and dropped |
| Username | no | Overrides the webhook's bot name for these messages |
| Avatar URL | no | Overrides the webhook's avatar for these messages |

## Notes

- The webhook URL is the whole credential, so it is stored as a password
  field and is never written into a failure message.
- Discord answers `204 No Content` for a delivered webhook; anything else
  is reported with Discord's own error message and code.
- Only `discord.com` (and the legacy `discordapp.com`) webhook URLs are
  accepted; the host enforces the same host whitelist.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
