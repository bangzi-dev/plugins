# Pushover

Sends Bangzi up/down notifications to the [Pushover](https://pushover.net)
app on iOS and Android. Down alerts go out at high priority (1); recoveries
and tests at normal priority (0).

## Setup

1. Install Pushover on your phone and copy your **User Key** from the
   account page.
2. Register an application at pushover.net and copy its **API Token**.
3. Paste both into the plugin configuration.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Application token | yes | API token of the registered application |
| User key | yes | Your account's user key |
| Device name | no | Only deliver to this device, e.g. `iphone15` |

## Notes

- Pushover's emergency priority (2) is never used: it requires retry and
  expiry parameters plus escalation handling this plugin does not manage.
  High priority (1) already bypasses quiet hours on most configurations.
- The credentials ride in the form body, never in the URL, so failure
  messages can name the endpoint without leaking them.
- Package icon: [homarr-labs/dashboard-icons](https://github.com/homarr-labs/dashboard-icons)
  (Apache-2.0), viewBox widened to match the other official marks.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
