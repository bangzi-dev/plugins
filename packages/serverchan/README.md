# ServerChan (Server酱)

Sends Bangzi up/down notifications through [ServerChan](https://sct.ftqq.com),
which forwards them to WeChat, WeCom, email and whatever else the account has
bound.

## Setup

1. Log in at <https://sct.ftqq.com> and create a **SendKey** (it looks like
   `SCT123456789abcdef`).
2. Bind the channels you want to receive messages on.
3. Paste the SendKey into the plugin configuration.

## Configuration

| Field | Required | Notes |
|---|---|---|
| SendKey | yes | From sct.ftqq.com |
| Message title | no | Overrides the generated title |

## Notes

- The message body is markdown; ServerChan renders it in the WeChat message.
- ServerChan rate-limits per account (5 messages per minute on the free tier);
  the Bangzi host throttles and de-duplicates before calling this plugin.
- Only `sctapi.ftqq.com` is contacted; the host enforces that whitelist.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
