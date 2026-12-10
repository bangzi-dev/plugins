// PagerDuty Events API v2 notifier.
//
// A down event opens (or reuses) an incident and the matching recovered
// event closes it: both carry the same deterministic `dedup_key`, so
// PagerDuty pairs them into one incident instead of a trigger with no
// resolve. Change events live on a separate endpoint and take no
// `event_action`/`dedup_key`; the test button posts there so it records a
// change on the service without opening an incident anyone must ack.

const ENDPOINT = 'https://events.pagerduty.com/v2/enqueue';
const CHANGE_ENDPOINT = 'https://events.pagerduty.com/v2/change/enqueue';
const SEVERITIES = ['critical', 'error', 'warning', 'info'];

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface PagerDutyConfig {
  integrationKey: string;
  severity: string;
}

interface PagerDutyBody {
  routing_key: string;
  // Only the alert endpoint takes these; a change event must not send them.
  event_action?: 'trigger' | 'resolve';
  dedup_key?: string;
  payload?: Record<string, unknown>;
}

interface PagerDutyResponse {
  status?: string;
  message?: string;
  errors?: string[];
}

function readConfig(config: Record<string, unknown>): PagerDutyConfig {
  if (!config || typeof config.integrationKey !== 'string' || !config.integrationKey) {
    throw new Error('notifier-pagerduty: integrationKey is required');
  }
  const severity = typeof config.severity === 'string' && config.severity ? config.severity : 'critical';
  if (SEVERITIES.indexOf(severity) < 0) {
    throw new Error('notifier-pagerduty: severity "' + severity + '" is not one of ' + SEVERITIES.join(', '));
  }
  return {
    integrationKey: config.integrationKey,
    severity: severity,
  };
}

function dedupKey(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  // The monitor id is stable across the down/recovered pair; name and URL
  // are the fallback for events that arrive without one.
  const base = monitor.id ? 'm-' + monitor.id : (monitor.name || 'monitor') + ':' + (monitor.url || '');
  return ('bangzi:' + base.replace(/[^A-Za-z0-9:._-]/g, '-')).slice(0, 200);
}

function customDetails(event: BangziEvent): Record<string, unknown> {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  const details: Record<string, unknown> = {};
  if (monitor.url) details.url = monitor.url;
  if (check.status) details.status = check.status;
  if (check.statusCode !== null && check.statusCode !== undefined) details.statusCode = check.statusCode;
  if (check.latencyMs !== null && check.latencyMs !== undefined) details.latencyMs = check.latencyMs;
  if (check.error) details.error = check.error;
  if (event.incident && event.incident.consecutiveFailures !== undefined) {
    details.consecutiveFailures = event.incident.consecutiveFailures;
  }
  if (event.probe) details.probe = event.probe;
  if (event.occurredAt) details.occurredAt = event.occurredAt;
  return details;
}

// PagerDuty caps `payload.summary` at 1024 characters; truncate on a
// boundary so a surrogate pair is never split.
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end) || 0;
    const size = cp > 0xffff ? 2 : 1;
    if (end + size > limit - 1) break;
    end += size;
  }
  return text.slice(0, end) + '…';
}

function buildBody(event: BangziEvent, config: PagerDutyConfig): PagerDutyBody {
  const monitor: BangziMonitor = event.monitor || {};
  if (event.type === 'test') {
    return {
      routing_key: config.integrationKey,
      payload: {
        summary: 'Bangzi test notification: the PagerDuty channel is working.',
        source: 'Bangzi',
        timestamp: event.occurredAt,
        custom_details: { test: true },
      },
    };
  }
  if (event.type === 'down') {
    return {
      routing_key: config.integrationKey,
      event_action: 'trigger',
      dedup_key: dedupKey(event),
      payload: {
        summary: truncate('DOWN: ' + (monitor.name || 'monitor') + ' is unreachable', 1024),
        source: 'Bangzi',
        severity: config.severity,
        timestamp: event.occurredAt,
        component: monitor.name,
        custom_details: customDetails(event),
      },
    };
  }
  // Resolve needs only the routing key and the dedup key it pairs with.
  return {
    routing_key: config.integrationKey,
    event_action: 'resolve',
    dedup_key: dedupKey(event),
  };
}

// A failed host call arrives as a GoError with the worker's own frames.
// The integration key travels in the body, not the URL, so the endpoint is
// safe to name; keep only the reason that follows Go's `Post "..."` wrapper.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  if (at >= 0) return message.slice(at + 3);
  // No Go wrapper to strip: scrub any URL rather than echo one back,
  // since a URL here can carry a credential or a replayable signature.
  return message.replace(/https?:\/\/\S+/g, '<url>');
}

function send(event: BangziEvent, config: PagerDutyConfig): { ok: boolean } {
  const endpoint = event.type === 'test' ? CHANGE_ENDPOINT : ENDPOINT;
  let response: HostHttpResponse;
  try {
    response = host.http.post(endpoint, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildBody(event, config)),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-pagerduty: could not reach ' + endpoint.split('/')[2] + ': ' + hostErrorReason(cause));
  }

  let result: PagerDutyResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    // PagerDuty answers some rejections (e.g. a malformed routing key) in
    // plain text instead of the usual JSON errors object — verified live:
    // a fake key gets `400 Invalid routing key`.
    const detail = response.body.trim();
    if (response.status >= 200 && response.status <= 299) {
      throw new Error('notifier-pagerduty: unexpected response (HTTP ' + response.status + '): ' + response.body);
    }
    throw new Error('notifier-pagerduty: ' + (detail || 'unknown error') + ' (HTTP ' + response.status + ')');
  }
  if (response.status < 200 || response.status > 299 || result.status !== 'success') {
    const detail = (result.errors && result.errors.length ? result.errors.join('; ') : '') || result.message || 'unknown error';
    throw new Error('notifier-pagerduty: ' + detail + ' (' + (result.status || 'HTTP ' + response.status) + ')');
  }
  return { ok: true };
}

const plugin: BangziNotifierPlugin = {
  notify: function (event, config) {
    return send(event, readConfig(config));
  },
  test: function (config) {
    const event: BangziEvent = { type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() };
    send(event, readConfig(config));
    return { ok: true, message: 'PagerDuty test event sent' };
  },
};

export = plugin;
