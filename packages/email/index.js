// Email notifier over an HTTP mail API.
//
// This plugin does NOT speak SMTP. The sandbox has no raw sockets and no TLS
// upgrade, so an SMTP session (STARTTLS in particular) is out of reach; a
// hosted HTTPS mail API is the only way to deliver mail from here. The default
// endpoint is Resend, and the request body is the Resend shape.

const DEFAULT_ENDPOINT = 'https://api.resend.com/emails';
const ALLOWED_HOSTS = ['api.resend.com'];

function resolveEndpoint(config) {
  const raw = config.endpoint ? String(config.endpoint) : DEFAULT_ENDPOINT;
  const match = /^https:\/\/([^/?#:]+)/.exec(raw);
  if (!match) throw new Error('email: endpoint must be an https:// URL, got "' + raw + '"');

  const hostname = match[1].toLowerCase();
  if (ALLOWED_HOSTS.indexOf(hostname) < 0) {
    throw new Error('email: host "' + hostname + '" is outside the plugin network permissions (allowed: ' + ALLOWED_HOSTS.join(', ') + ')');
  }
  return raw;
}

function parseRecipients(value) {
  if (Array.isArray(value)) return value.map(String);
  const parts = String(value).split(',');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const trimmed = parts[i].trim();
    if (trimmed !== '') out.push(trimmed);
  }
  return out;
}

function buildSubject(event, config) {
  if (config.subject) return String(config.subject);
  const monitor = event.monitor || {};
  if (event.type === 'test') return 'Bangzi test notification';
  if (event.type === 'down') return '[Bangzi] DOWN: ' + monitor.name;
  return '[Bangzi] RECOVERED: ' + monitor.name;
}

function buildText(event) {
  const monitor = event.monitor || {};
  const check = event.check || {};
  if (event.type === 'test') {
    return 'This is a test notification from Bangzi. The email channel is working.\n';
  }

  const lines = [];
  lines.push(event.type === 'down' ? 'Monitor is DOWN: ' + monitor.name : 'Monitor RECOVERED: ' + monitor.name);
  if (monitor.url) lines.push('URL: ' + monitor.url);
  if (check.statusCode) lines.push('Status code: ' + check.statusCode);
  if (check.latencyMs !== null && check.latencyMs !== undefined) lines.push('Latency: ' + check.latencyMs + 'ms');
  if (check.error) lines.push('Error: ' + check.error);
  if (event.incident && event.incident.consecutiveFailures !== undefined) {
    lines.push('Consecutive failures: ' + event.incident.consecutiveFailures);
  }
  if (event.probe) lines.push('Probe: ' + event.probe);
  if (event.occurredAt) lines.push('Time: ' + event.occurredAt);
  return lines.join('\n') + '\n';
}

function send(event, config) {
  if (!config || !config.apiKey) throw new Error('email: apiKey is required');
  if (!config.from) throw new Error('email: from is required');

  const recipients = parseRecipients(config.to);
  if (recipients.length === 0) throw new Error('email: at least one recipient is required');

  const body = {
    from: String(config.from),
    to: recipients,
    subject: buildSubject(event, config),
    text: buildText(event),
  };

  const response = host.http.post(resolveEndpoint(config), {
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + String(config.apiKey),
    },
    body: JSON.stringify(body),
    timeoutMs: 8000,
  });

  if (response.status < 200 || response.status > 299) {
    throw new Error('email: mail API returned HTTP ' + response.status + ': ' + response.body);
  }
  return { ok: true };
}

module.exports = {
  notify: function (event, config) {
    return send(event, config);
  },
  test: function (config) {
    send({ type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() }, config);
    return { ok: true, message: 'Test email sent' };
  },
};
