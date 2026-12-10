# ntfy

Publishes Bangzi up/down notifications to a topic on the public
[ntfy.sh](https://ntfy.sh) service via its JSON publishing API. Down alerts
publish at maximum priority (5); recoveries and tests at priority 3.

## Setup

1. Install the ntfy app (Android/iOS) or open <https://ntfy.sh/app>.
2. **Subscribe to a topic** — pick a hard-to-guess name; anyone who knows
   the topic name can subscribe and read what is published to it.
3. Enter the same topic name in the plugin configuration.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Topic | yes | The topic to publish to and subscribe to in the app |
| Access token | no | ntfy.sh account token (`tk_...`) for protected topics |

## Notes

- This plugin targets the public `ntfy.sh` server only. A plugin's network
  whitelist is fixed when it is published, so an arbitrary self-hosted
  ntfy server cannot be declared here; self-hosters can use the host's
  built-in webhook template against their own server instead.
- Tapping a notification opens the monitored URL (`click`).

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
