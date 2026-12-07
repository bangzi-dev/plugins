# WeCom Group Robot (企业微信群机器人)

Sends Bangzi up/down notifications to a WeCom (WeChat Work) group robot.

## Setup

1. In WeCom, open the group → **Group Settings** → **Add Group Robot** →
   **Create new robot**.
2. Copy the webhook URL; the `key=...` query parameter is the **Robot key** for
   this plugin.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Robot key | yes | `key` from the webhook URL |
| Message type | no | `markdown` (default) or `text` |
| @ mobile numbers | no | Array of phone numbers |

## Notes

- WeCom's `mentioned_mobile_list` is only accepted on **text** messages. In
  markdown mode the plugin appends the numbers as plain `@<number>` lines
  instead of dropping them, so the mention is visible but does not trigger a
  push notification. Use `text` if you need real mentions.
- A robot is rate-limited to 20 messages per minute; the Bangzi host throttles.
- Only `qyapi.weixin.qq.com` is contacted; the host enforces that whitelist.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
