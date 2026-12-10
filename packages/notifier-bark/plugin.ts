// Bark iOS push notifier.
//
// Bark accepts a JSON push on `<server>/push`. The server is configurable
// because people self-host it, but the host only lets this plugin reach hosts
// declared in the manifest, so the same list is repeated here to fail with a
// useful message instead of an opaque permission error.

const DEFAULT_SERVER = 'https://api.day.app';
const ALLOWED_HOSTS = ['api.day.app', '*.day.app'];

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface BarkConfig {
  deviceKey: string;
  server: string;
  group: string;
}

// The push body, and the two fields of Bark's response this plugin reads.
interface BarkPayload {
  device_key: string;
  title: string;
  body: string;
  group?: string;
}

interface BarkResponse {
  code?: number;
  message?: string;
}

function readConfig(config: Record<string, unknown>): BarkConfig {
  if (!config || typeof config.deviceKey !== 'string' || !config.deviceKey) {
    throw new Error('notifier-bark: deviceKey is required');
  }
  return {
    deviceKey: config.deviceKey,
    server: typeof config.server === 'string' ? config.server : '',
    group: typeof config.group === 'string' ? config.group : '',
  };
}

function resolveServer(config: BarkConfig): string {
  const raw = config.server || DEFAULT_SERVER;
  const server = raw.replace(/\/+$/, '');
  const match = /^https:\/\/([^/?#:]+)/.exec(server);
  if (!match) throw new Error('notifier-bark: server must be an https:// URL, got "' + raw + '"');

  const hostname = match[1].toLowerCase();
  let allowed = false;
  for (let i = 0; i < ALLOWED_HOSTS.length; i++) {
    const pattern = ALLOWED_HOSTS[i];
    if (pattern === hostname) {
      allowed = true;
      break;
    }
    if (pattern.charAt(0) === '*' && hostname.length > pattern.length - 1 && hostname.endsWith(pattern.slice(1))) {
      allowed = true;
      break;
    }
  }
  if (!allowed) {
    throw new Error('notifier-bark: host "' + hostname + '" is outside the plugin network permissions (allowed: ' + ALLOWED_HOSTS.join(', ') + ')');
  }
  return server;
}

function buildTitle(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  if (event.type === 'test') return 'Bangzi test notification';
  if (event.type === 'down') return '🔴 DOWN: ' + monitor.name;
  return '🟢 RECOVERED: ' + monitor.name;
}

function buildBody(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') return 'The Bark channel is working.';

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

// A failed host call arrives as a GoError: its stack is the worker's internals and its
// message quotes the URL it dialled. Neither belongs in a stored failure, so keep only
// what follows Go's `Post "..."` wrapper.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  return at === -1 ? message : message.slice(at + 3);
}

function send(event: BangziEvent, config: BarkConfig): { ok: boolean } {
  const body: BarkPayload = {
    device_key: config.deviceKey,
    title: buildTitle(event),
    body: buildBody(event),
  };
  if (config.group) body.group = config.group;

  const url = resolveServer(config) + '/push';
  let response: HostHttpResponse;
  try {
    response = host.http.post(url, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
  } catch (cause) {
    // Only the call sits in this try, so whatever threw is the host failing to reach Bark.
    throw new Error('notifier-bark: could not reach ' + url + ': ' + hostErrorReason(cause));
  }

  let result: BarkResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('notifier-bark: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.code !== undefined && result.code !== 200) {
    throw new Error('notifier-bark: ' + (result.message || 'unknown error') + ' (code ' + result.code + ')');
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
    return { ok: true, message: 'Bark test message sent' };
  },
};

export = plugin;
