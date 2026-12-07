# Feishu Custom Bot (飞书自定义机器人)

Sends Bangzi up/down notifications to a Feishu (Lark) custom bot.

## Setup

1. In Feishu, open the group → **Settings** → **Bots** → **Add Bot** →
   **Custom Bot**.
2. Copy the webhook URL. Its last path segment (`.../open-apis/bot/v2/hook/xxxxxxxx`)
   is the **Bot token** for this plugin.
3. Pick a security setting:
   - **Signature verification (签名校验)** — copy the secret into
     **Signing secret**. The plugin puts `timestamp` and `sign` in the request
     body, exactly as Feishu requires.
   - **Custom keyword (自定义关键词)** — put the keyword into **Custom keyword**.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Bot token | yes | Last path segment of the webhook URL |
| Signing secret | no | Enables signature verification |
| Custom keyword | no | Prefixed to messages that do not already contain it |

## Notes

- Messages use `msg_type: "text"`; Feishu renders them as plain text.
- The signature timestamp is in **seconds** and is only valid for one hour, so
  a notification that was queued for longer than that will be rejected — the
  host throttles well below that window.
- Only `open.feishu.cn` is contacted; the host enforces that whitelist.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
