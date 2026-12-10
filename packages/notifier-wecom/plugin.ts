// WeCom (WeChat Work) group robot notifier.
//
// WeCom only accepts `mentioned_mobile_list` on text messages, so mentions are
// sent natively in text mode and rendered as plain "@<number>" lines in
// markdown mode. That keeps one configuration working in both modes instead of
// silently dropping the mention.

const ENDPOINT = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=';

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface WeComConfig {
  key: string;
  messageType: string;
  mentionedMobiles: string[];
}

// One of the two bodies WeCom accepts; each mode carries its own payload object.
interface WeComBody {
  msgtype: 'text' | 'markdown';
  text?: { content: string; mentioned_mobile_list: string[] };
  markdown?: { content: string };
}

interface WeComResponse {
  errcode?: number;
  errmsg?: string;
}

function readConfig(config: Record<string, unknown>): WeComConfig {
  // The webhook key is the whole credential: it is the query string and nothing else.
  if (!config || typeof config.key !== 'string' || !config.key) {
    throw new Error('notifier-wecom: key is required');
  }
  return {
    key: config.key,
    messageType: typeof config.messageType === 'string' ? config.messageType : '',
    mentionedMobiles: Array.isArray(config.mentionedMobiles) ? config.mentionedMobiles.map(String) : [],
  };
}

function buildText(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') {
    return 'Bangzi test notification: the WeCom channel is working.';
  }

  const title =
    event.type === 'down'
      ? '🔴 DOWN: ' + monitor.name + ' is unreachable'
      : '🟢 RECOVERED: ' + monitor.name + ' is back up';
  const lines = [title];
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

// A failed host call arrives as a GoError: its stack is the worker's internals, and its
// message quotes the URL it dialled — here the webhook key. Keep only what follows Go's
// `Post "..."` wrapper, and name the host, so the secret stays out of the record.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  return at === -1 ? message : message.slice(at + 3);
}

function send(event: BangziEvent, config: WeComConfig): { ok: boolean } {
  const mentioned = config.mentionedMobiles;
  const text = buildText(event);
  let body: WeComBody;

  if (config.messageType === 'text') {
    body = { msgtype: 'text', text: { content: text, mentioned_mobile_list: mentioned } };
  } else {
    const content = mentioned.length ? text + '\n\n' + mentioned.map((m) => '@' + m).join(' ') : text;
    body = { msgtype: 'markdown', markdown: { content: content } };
  }

  let response: HostHttpResponse;
  try {
    response = host.http.post(ENDPOINT + host.crypto.urlEncode(config.key), {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-wecom: could not reach ' + ENDPOINT.split('/')[2] + ': ' + hostErrorReason(cause));
  }

  let result: WeComResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('notifier-wecom: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.errcode !== 0) {
    throw new Error('notifier-wecom: ' + (result.errmsg || 'unknown error') + ' (errcode ' + result.errcode + ')');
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
    return { ok: true, message: 'WeCom test message sent' };
  },
};

export = plugin;
