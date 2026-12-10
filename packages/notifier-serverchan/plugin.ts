// ServerChan (Server酱) notifier.
//
// ServerChan's Turbot endpoint takes a title plus a markdown body (`desp`) and
// fans the message out to whatever channels the account has bound.

const ENDPOINT = 'https://sctapi.ftqq.com/';

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface ServerChanConfig {
  sendKey: string;
  title: string;
}

interface ServerChanResponse {
  code?: number;
  message?: string;
}

function readConfig(config: Record<string, unknown>): ServerChanConfig {
  // The send key is the whole credential: it is the URL path and nothing else.
  if (!config || typeof config.sendKey !== 'string' || !config.sendKey) {
    throw new Error('notifier-serverchan: sendKey is required');
  }
  return {
    sendKey: config.sendKey,
    title: typeof config.title === 'string' ? config.title : '',
  };
}

function buildTitle(event: BangziEvent, config: ServerChanConfig): string {
  if (config.title) return config.title;
  const monitor: BangziMonitor = event.monitor || {};
  if (event.type === 'test') return 'Bangzi test notification';
  if (event.type === 'down') return '🔴 DOWN: ' + monitor.name;
  return '🟢 RECOVERED: ' + monitor.name;
}

function buildDesp(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') {
    return 'The ServerChan channel is working.';
  }

  const lines: string[] = [];
  if (monitor.url) lines.push('**URL**: ' + monitor.url);
  if (check.statusCode) lines.push('**Status code**: ' + check.statusCode);
  if (check.latencyMs !== null && check.latencyMs !== undefined) lines.push('**Latency**: ' + check.latencyMs + 'ms');
  if (check.error) lines.push('**Error**: ' + check.error);
  if (event.incident && event.incident.consecutiveFailures !== undefined) {
    lines.push('**Consecutive failures**: ' + event.incident.consecutiveFailures);
  }
  if (event.probe) lines.push('**Probe**: ' + event.probe);
  if (event.occurredAt) lines.push('**Time**: ' + event.occurredAt);
  return lines.join('\n\n');
}

// A failed host call arrives as a GoError: its stack is the worker's internals, and its
// message quotes the URL it dialled — here the SendKey. Keep only what follows Go's
// `Post "..."` wrapper, and name the host, so the secret stays out of the record.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  return at === -1 ? message : message.slice(at + 3);
}

function send(event: BangziEvent, config: ServerChanConfig): { ok: boolean } {
  const body = { title: buildTitle(event, config), desp: buildDesp(event) };
  const url = ENDPOINT + host.crypto.urlEncode(config.sendKey) + '.send';
  let response: HostHttpResponse;
  try {
    response = host.http.post(url, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-serverchan: could not reach ' + url.split('/')[2] + ': ' + hostErrorReason(cause));
  }

  let result: ServerChanResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('notifier-serverchan: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.code !== 0) {
    throw new Error('notifier-serverchan: ' + (result.message || 'unknown error') + ' (code ' + result.code + ')');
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
    return { ok: true, message: 'ServerChan test message sent' };
  },
};

export = plugin;
