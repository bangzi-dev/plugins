# Telegram Bot

Sends Bangzi up/down notifications to a Telegram chat through the Bot API.

## Setup

1. Talk to [@BotFather](https://t.me/BotFather), send `/newbot` and copy the
   token it gives you.
2. Add the bot to the group or channel you want to alert in (for a channel, add
   it as an administrator).
3. Find the chat id — for a group it looks like `-1001234567890`, for a public
   channel you can use `@channelusername`.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Bot token | yes | From @BotFather |
| Chat ID | yes | Numeric id or `@username` |
| Parse mode | no | `none` (default), `Markdown` or `HTML` |

## Notes

- `none` sends plain text and is the safest default: Telegram rejects messages
  whose Markdown/HTML does not parse, which would turn an alert into a
  delivery failure. The generated text contains URLs and error strings, so it
  is not escaped for any parse mode.
- Numeric chat ids are sent as JSON numbers, `@usernames` as strings, which is
  what the Bot API expects.
- If the host passes `chatIdOverride` on the event, that value wins over the
  configured **Chat ID**; this is how a single bot can fan out to different
  chats per monitor.
- Only `api.telegram.org` is contacted; the host enforces that whitelist.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
