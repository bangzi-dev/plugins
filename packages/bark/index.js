// Bark iOS push notifier.
//
// Bark accepts a JSON push on `<server>/push`. The server is configurable
// because people self-host it, but the host only lets this plugin reach hosts
// declared in the manifest, so the same list is repeated here to fail with a
// useful message instead of an opaque permission error.

const DEFAULT_SERVER = 'https://api.day.app';
const ALLOWED_HOSTS = ['api.day.app', '*.day.app'];

function resolveServer(config) {
  const raw = config.server ? String(config.server) : DEFAULT_SERVER;
  const server = raw.replace(/\/+$/, '');
  const match = /^https:\/\/([^/?#:]+)/.exec(server);
  if (!match) throw new Error('bark: server must be an https:// URL, got "' + raw + '"');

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
    throw new Error('bark: host "' + hostname + '" is outside the plugin network permissions (allowed: ' + ALLOWED_HOSTS.join(', ') + ')');
  }
  return server;
}

function buildTitle(event) {
  const monitor = event.monitor || {};
  if (event.type === 'test') return 'Bangzi test notification';
  if (event.type === 'down') return '🔴 DOWN: ' + monitor.name;
  return '🟢 RECOVERED: ' + monitor.name;
}

function buildBody(event) {
  const monitor = event.monitor || {};
  const check = event.check || {};
  if (event.type === 'test') return 'The Bark channel is working.';

  const lines = [];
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

function send(event, config) {
  if (!config || !config.deviceKey) throw new Error('bark: deviceKey is required');

  const body = {
    device_key: String(config.deviceKey),
    title: buildTitle(event),
    body: buildBody(event),
  };
  if (config.group) body.group = String(config.group);

  const response = host.http.post(resolveServer(config) + '/push', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 8000,
  });

  let result;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('bark: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.code !== undefined && result.code !== 200) {
    throw new Error('bark: ' + (result.message || 'unknown error') + ' (code ' + result.code + ')');
  }
  return { ok: true };
}

module.exports = {
  notify: function (event, config) {
    return send(event, config);
  },
  test: function (config) {
    send({ type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() }, config);
    return { ok: true, message: 'Bark test message sent' };
  },
};
