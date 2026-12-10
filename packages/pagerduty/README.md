# PagerDuty

Opens and resolves PagerDuty incidents from Bangzi up/down alerts through
the [Events API v2](https://developer.pagerduty.com/api-reference/08-enqueue-event).
A down alert triggers an incident; the matching recovered alert resolves
the same incident.

## Setup

1. In PagerDuty, open the service you want alerts on.
2. **Integrations → Add integration → Events API v2** and copy the
   **Integration Key**.
3. Paste the key into the plugin configuration.

## Configuration

| Field | Required | Notes |
|---|---|---|
| Integration key | yes | Routing key of the Events API v2 integration |
| Severity | no | `critical` (default), `error`, `warning` or `info` for the triggered incident |

## Notes

- Trigger and resolve share a deterministic `dedup_key` derived from the
  monitor, so one outage is one incident: repeated down alerts update it
  instead of opening new ones, and recovery closes it.
- The **Send test** button posts a `change` event to the separate change
  endpoint (`/v2/change/enqueue`), which PagerDuty records on the service
  without paging anyone. Change events cannot be sent through ruleset
  integration keys (keys beginning with `R`) — if the test button is
  rejected with one of those, use a plain Events API v2 integration key.
- Alert details (URL, status code, latency, error, probe) ride along in
  `custom_details` on the incident.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
