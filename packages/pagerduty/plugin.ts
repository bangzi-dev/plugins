// PagerDuty Events API v2 notifier.
//
// A down event opens (or reuses) an incident and the matching recovered
// event closes it: both carry the same deterministic `dedup_key`, so
// PagerDuty pairs them into one incident instead of a trigger with no
// resolve. The test button sends a `change` event, which PagerDuty records
// without opening an incident anyone has to acknowledge.

const ENDPOINT = 'https://events.pagerduty.com/v2/enqueue';

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface PagerDutyConfig {
  integrationKey: string;
  severity: string;
}

interface PagerDutyBody {
  routing_key: string;
  event_action: 'trigger' | 'resolve' | 'change';
  dedup_key: string;
  payload?: Record<string, unknown>;
}

interface PagerDutyResponse {
  status?: string;
  message?: string;
  errors?: string[];
}

function readConfig(config: Record<string, unknown>): PagerDutyConfig {
  if (!config || typeof config.integrationKey !== 'string' || !config.integrationKey) {
    throw new Error('pagerduty: integrationKey is required');
  }
  return {
    integrationKey: config.integrationKey,
    severity: typeof config.severity === 'string' && config.severity ? config.severity : 'critical',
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

function buildBody(event: BangziEvent, config: PagerDutyConfig): PagerDutyBody {
  const monitor: BangziMonitor = event.monitor || {};
  if (event.type === 'test') {
    return {
      routing_key: config.integrationKey,
      event_action: 'change',
      dedup_key: 'bangzi:test',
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
        summary: 'DOWN: ' + (monitor.name || 'monitor') + ' is unreachable',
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
  return at === -1 ? message : message.slice(at + 3);
}

function send(event: BangziEvent, config: PagerDutyConfig): { ok: boolean } {
  let response: HostHttpResponse;
  try {
    response = host.http.post(ENDPOINT, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildBody(event, config)),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('pagerduty: could not reach ' + ENDPOINT.split('/')[2] + ': ' + hostErrorReason(cause));
  }

  let result: PagerDutyResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('pagerduty: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (response.status < 200 || response.status > 299 || result.status !== 'success') {
    const detail = (result.errors && result.errors.length ? result.errors.join('; ') : '') || result.message || 'unknown error';
    throw new Error('pagerduty: ' + detail + ' (' + (result.status || 'HTTP ' + response.status) + ')');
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
