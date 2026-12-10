# Slack Webhook

Sends Bangzi up/down notifications to a Slack channel through an
[incoming webhook](https://api.slack.com/messaging/webhooks), formatted
with Block Kit (a header block plus a section block) and a plain-text
fallback for clients that do not render blocks.

## Setup

1. In Slack, create an app (or use **Incoming Webhooks** on an existing one)
   and enable incoming webhooks for your channel.
2. Copy the webhook URL (`https://hooks.slack.com/services/...`).
3. Paste it into the plugin configuration.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Webhook URL | yes | `https://hooks.slack.com/services/<team>/<bot>/<secret>` |
| Channel | no | Only legacy webhooks honour this; app-installed webhooks ignore it and always post to the channel they were installed in |

## Notes

- Slack reports many failures as a plain-text body (`channel_not_found`,
  `no_service`, …) sometimes behind a 200. This plugin treats anything
  other than a 2xx with body `ok` as a failure and quotes Slack's word.
- The webhook URL is the whole credential, so it is stored as a password
  field and never written into a failure message.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
