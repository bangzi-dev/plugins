# Bark Push

Sends Bangzi up/down notifications to the [Bark](https://github.com/Finb/Bark)
iOS app.

## Setup

1. Install Bark from the App Store and open it.
2. Copy the **device key** shown on the main screen (or the last path segment
   of the push URL).
3. Paste it into the plugin configuration. The default server
   `https://api.day.app` works out of the box.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Device key | yes | From the Bark app |
| Bark server | no | Defaults to `https://api.day.app` |
| Notification group | no | Bark group name, keeps alerts together |

## Notes

- Self-hosted Bark servers are supported **only on `*.day.app` hosts**, because
  the plugin's network permissions are fixed at publish time and the host
  enforces them. If you run Bark on your own domain, open an issue on this
  repository — widening the whitelist means a new plugin version.
- The push uses Bark's JSON endpoint (`POST <server>/push`), which supports
  titles and groups; the URL form (`/<key>/<title>/<body>`) is not used because
  it cannot carry a group.
- Only the hosts listed in the manifest are contacted; the host enforces that.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
