// Pushover notifier.
//
// Pushover's message API takes a form-encoded POST (token, user, title,
// message) rather than JSON, so the body is assembled field by field.
// Priority 2 (emergency) is deliberately never sent: it requires retry
// and expire parameters and escalation semantics this plugin does not
// manage — a down alert goes out at high priority (1), the rest normal.

const ENDPOINT = 'https://api.pushover.net/1/messages.json';

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface PushoverConfig {
  apiToken: string;
  userKey: string;
  device: string;
}

interface PushoverResponse {
  status?: number;
  errors?: string[];
}

function readConfig(config: Record<string, unknown>): PushoverConfig {
  if (!config || typeof config.apiToken !== 'string' || !config.apiToken) {
    throw new Error('notifier-pushover: apiToken is required');
  }
  if (typeof config.userKey !== 'string' || !config.userKey) {
    throw new Error('notifier-pushover: userKey is required');
  }
  return {
    apiToken: config.apiToken,
    userKey: config.userKey,
    device: typeof config.device === 'string' ? config.device : '',
  };
}

function buildTitle(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  if (event.type === 'test') return 'Bangzi test notification';
  if (event.type === 'down') return '🔴 DOWN: ' + (monitor.name || 'monitor') + ' is unreachable';
  return '🟢 RECOVERED: ' + (monitor.name || 'monitor') + ' is back up';
}

function buildMessage(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') {
    return 'The Pushover channel is working.';
  }

  const lines: string[] = [];
  if (monitor.url) lines.push('URL: ' + monitor.url);
  if (check.statusCode) lines.push('Status code: ' + check.statusCode);
  if (check.latencyMs !== null && check.latencyMs !== undefined) lines.push('Latency: ' + check.latencyMs + 'ms');
  if (check.error) lines.push('Error: ' + check.error);
  if (event.incident && event.incident.consecutiveFailures !== undefined) {
    lines.push('Consecutive failures: ' + event.incident.consecutiveFailures);
  }
  if (event.probe) lines.push('Probe: ' + event.probe);
  return lines.join('\n');
}

function formField(value: string): string {
  return host.crypto.urlEncode(value);
}

// Pushover rejects titles over 250 characters and messages over 1024
// instead of truncating them; truncation never splits a surrogate pair
// at the cut.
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

// A failed host call arrives as a GoError with the worker's own frames.
// Both credentials ride in the form body, not the URL, so the endpoint is
// safe to name; keep only the reason after Go's `Post "..."` wrapper.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  if (at >= 0) return message.slice(at + 3);
  // No Go wrapper to strip: scrub any URL rather than echo one back,
  // since a URL here can carry a credential or a replayable signature.
  return message.replace(/https?:\/\/\S+/g, '<url>');
}

function send(event: BangziEvent, config: PushoverConfig): { ok: boolean } {
  const fields: Array<[string, string]> = [
    ['token', config.apiToken],
    ['user', config.userKey],
    ['title', truncate(buildTitle(event), 250)],
    ['message', truncate(buildMessage(event), 1024)],
    ['priority', event.type === 'down' ? '1' : '0'],
  ];
  if (config.device) fields.push(['device', config.device]);
  const body = fields.map((f) => formField(f[0]) + '=' + formField(f[1])).join('&');

  let response: HostHttpResponse;
  try {
    response = host.http.post(ENDPOINT, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body,
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-pushover: could not reach ' + ENDPOINT.split('/')[2] + ': ' + hostErrorReason(cause));
  }

  let result: PushoverResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('notifier-pushover: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.status !== 1) {
    const detail = result.errors && result.errors.length ? result.errors.join('; ') : 'unknown error';
    throw new Error('notifier-pushover: ' + detail + ' (HTTP ' + response.status + ')');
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
    return { ok: true, message: 'Pushover test message sent' };
  },
};

export = plugin;
