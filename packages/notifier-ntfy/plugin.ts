// ntfy notifier (JSON publishing API).
//
// Publishing is a single JSON POST to the server root naming the topic;
// the response carries the stored message back as `event: "message"`.
// This plugin targets the public ntfy.sh server: the manifest's network
// whitelist is fixed at publish time, so an arbitrary self-hosted server
// cannot be declared — self-hosters use the host's built-in webhook
// template against their own server instead.

const ENDPOINT = 'https://ntfy.sh/';

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface NtfyConfig {
  topic: string;
  accessToken: string;
}

interface NtfyBody {
  topic: string;
  title: string;
  message: string;
  priority: number;
  tags: string[];
  click?: string;
}

interface NtfyResponse {
  event?: string;
  error?: string;
  message?: string;
}

function readConfig(config: Record<string, unknown>): NtfyConfig {
  if (!config || typeof config.topic !== 'string' || !config.topic.trim()) {
    throw new Error('notifier-ntfy: topic is required');
  }
  const topic = config.topic.trim();
  // ntfy topics are 1-64 characters of letters, digits, '-' and '_';
  // reject anything else here rather than as a server round-trip.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) {
    throw new Error('notifier-ntfy: topic must be 1-64 letters, digits, "-" or "_"');
  }
  return {
    topic: topic,
    accessToken: typeof config.accessToken === 'string' ? config.accessToken : '',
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
    return 'The ntfy channel is working. You will receive alerts for this topic here.';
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

// ntfy limits titles to 1024 bytes and messages to 4096 bytes. Truncating
// to 256 / 1024 UTF-16 units stays inside both for any script and never
// splits a surrogate pair at the cut.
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

function buildBody(event: BangziEvent, config: NtfyConfig): NtfyBody {
  const monitor: BangziMonitor = event.monitor || {};
  // ntfy priorities run 1 (min) to 5 (max): a down alert heads-up at 5, a
  // recovery or test at the default-ish 3 so it never out-shouts the outage.
  const body: NtfyBody = {
    topic: config.topic,
    title: truncate(buildTitle(event), 256),
    message: truncate(buildMessage(event), 1024),
    priority: event.type === 'down' ? 5 : 3,
    tags: event.type === 'down' ? ['warning'] : event.type === 'test' ? ['test_tube'] : ['heavy_check_mark'],
  };
  if (monitor.url) body.click = monitor.url;
  return body;
}

// A failed host call arrives as a GoError with the worker's own frames.
// The endpoint names no credential (the token, if any, is a header), so it
// is safe to name; keep only the reason after Go's `Post "..."` wrapper.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  if (at >= 0) return message.slice(at + 3);
  // No Go wrapper to strip: scrub any URL rather than echo one back,
  // since a URL here can carry a credential or a replayable signature.
  return message.replace(/https?:\/\/\S+/g, '<url>');
}

function send(event: BangziEvent, config: NtfyConfig): { ok: boolean } {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.accessToken) headers.Authorization = 'Bearer ' + config.accessToken;

  let response: HostHttpResponse;
  try {
    response = host.http.post(ENDPOINT, {
      headers: headers,
      body: JSON.stringify(buildBody(event, config)),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-ntfy: could not reach ' + ENDPOINT.split('/')[2] + ': ' + hostErrorReason(cause));
  }

  let result: NtfyResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('notifier-ntfy: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (response.status < 200 || response.status > 299 || result.event !== 'message') {
    const detail = result.error || result.message || 'unknown error';
    throw new Error('notifier-ntfy: ' + detail + ' (HTTP ' + response.status + ')');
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
    return { ok: true, message: 'ntfy test message sent' };
  },
};

export = plugin;
