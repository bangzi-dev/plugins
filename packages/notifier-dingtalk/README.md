# DingTalk Group Robot (钉钉群机器人)

Sends Bangzi up/down notifications to a DingTalk group robot.

## Setup

1. In DingTalk, open the group → **Group Settings** → **Smart Group Assistant**
   → **Add Robot** → **Custom (via Webhook)**.
2. Copy the webhook URL; the `access_token=...` query parameter is the
   **Access Token** for this plugin.
3. Pick a security setting:
   - **Signature (加签)** — copy the `SEC...` secret into **Signing secret**.
     Recommended: the request URL is signed and cannot be replayed.
   - **Custom keyword (自定义关键词)** — put the keyword into **Custom keyword**;
     the plugin makes sure every message contains it.
   - IP allowlist is not usable here, because Bangzi's outbound IP is whatever
     the host machine has.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Access Token | yes | `access_token` from the webhook URL |
| Signing secret | no | Enables signing mode; leave empty for keyword mode |
| Custom keyword | no | Prefixed to messages that do not already contain it |
| Mentioning | no | `nobody` (default), `everyone`, `specify-mobiles`, or `specify-users`, like Uptime Kuma's DingDing notification |
| @ mobile numbers | no | Mainland numbers validated and @-mentioned when Mentioning is `specify-mobiles`; also spelled out in the message body |
| @ user IDs | no | DingTalk user IDs @-mentioned when Mentioning is `specify-users` |

Configs saved before Mentioning existed keep mentioning their configured mobile numbers. |

## Notes

- DingTalk rate-limits a robot to 20 messages per minute. Throttling and
  de-duplication are handled by the Bangzi host, not by this plugin.
- Messages are sent as DingTalk markdown; the title and body are both kept in
  English plus the monitor fields you configured.
- Only `oapi.dingtalk.com` is contacted; the host enforces that whitelist.

## Testing

Use the **Send test** button on the notification channel, or from a checkout of
this repository:

```bash
bun test tests/notifiers.test.js
```
