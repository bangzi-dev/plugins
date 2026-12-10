// Email notifier built on the Resend API.
//
// This plugin does NOT speak SMTP. The sandbox has no raw sockets and no TLS
// upgrade, so an SMTP session (STARTTLS in particular) is out of reach; a
// hosted HTTPS mail API is the only way to deliver mail from here. The request
// body and the endpoint are Resend's, which is why the plugin carries that
// name rather than the generic one it shipped with.

const DEFAULT_ENDPOINT = 'https://api.resend.com/emails';
const ALLOWED_HOSTS = ['api.resend.com'];

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface ResendConfig {
  apiKey: string;
  from: string;
  // The schema asks for a string and the console can only type one, but a list
  // arrives just as easily from an API call, so both spellings survive to
  // parseRecipients.
  to: string | string[];
  endpoint: string;
  subject: string;
}

function readConfig(config: Record<string, unknown>): ResendConfig {
  if (!config || typeof config.apiKey !== 'string' || !config.apiKey) {
    throw new Error('notifier-resend: apiKey is required');
  }
  if (!config.from) throw new Error('notifier-resend: from is required');
  return {
    apiKey: config.apiKey,
    from: String(config.from),
    to: Array.isArray(config.to) ? config.to.map(String) : String(config.to || ''),
    endpoint: typeof config.endpoint === 'string' ? config.endpoint : '',
    subject: typeof config.subject === 'string' ? config.subject : '',
  };
}

function resolveEndpoint(config: ResendConfig): string {
  const raw = config.endpoint || DEFAULT_ENDPOINT;
  const match = /^https:\/\/([^/?#:]+)/.exec(raw);
  if (!match) throw new Error('notifier-resend: endpoint must be an https:// URL, got "' + raw + '"');

  const hostname = match[1].toLowerCase();
  if (ALLOWED_HOSTS.indexOf(hostname) < 0) {
    throw new Error('notifier-resend: host "' + hostname + '" is outside the plugin network permissions (allowed: ' + ALLOWED_HOSTS.join(', ') + ')');
  }
  return raw;
}

function parseRecipients(value: string | string[]): string[] {
  if (Array.isArray(value)) return value.map(String);
  const parts = String(value).split(',');
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const trimmed = parts[i].trim();
    if (trimmed !== '') out.push(trimmed);
  }
  return out;
}

function buildSubject(event: BangziEvent, config: ResendConfig): string {
  if (config.subject) return config.subject;
  const monitor: BangziMonitor = event.monitor || {};
  if (event.type === 'test') return 'Bangzi test notification';
  if (event.type === 'down') return '[Bangzi] DOWN: ' + monitor.name;
  return '[Bangzi] RECOVERED: ' + monitor.name;
}

function buildText(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') {
    return 'This is a test notification from Bangzi. The email channel is working.\n';
  }

  const lines: string[] = [];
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

// A failed host call arrives as a GoError: its stack is the worker's internals and its
// message quotes the URL and the reason. Keep the reason, drop the frames. The endpoint
// is safe to name here because the API key travels in a header, not the URL.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  return at === -1 ? message : message.slice(at + 3);
}

function send(event: BangziEvent, config: ResendConfig): { ok: boolean } {
  const recipients = parseRecipients(config.to);
  if (recipients.length === 0) throw new Error('notifier-resend: at least one recipient is required');

  const body = {
    from: String(config.from),
    to: recipients,
    subject: buildSubject(event, config),
    text: buildText(event),
  };

  const url = resolveEndpoint(config);
  let response: HostHttpResponse;
  try {
    response = host.http.post(url, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + config.apiKey,
      },
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-resend: could not reach ' + url + ': ' + hostErrorReason(cause));
  }

  if (response.status < 200 || response.status > 299) {
    throw new Error('notifier-resend: mail API returned HTTP ' + response.status + ': ' + response.body);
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
    return { ok: true, message: 'Test email sent' };
  },
};

export = plugin;
