// Feishu (Lark) custom bot notifier.
//
// Feishu's signature security setting does not sign the URL like DingTalk:
// the timestamp (in seconds) and the HMAC-SHA256 of "<timestamp>\n<secret>"
// travel in the JSON body next to the message.

const ENDPOINT = 'https://open.feishu.cn/open-apis/bot/v2/hook/';

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface FeishuConfig {
  token: string;
  secret: string;
  keyword: string;
}

// `timestamp` and `sign` only travel in signing mode.
interface FeishuBody {
  msg_type: string;
  content: { text: string };
  timestamp?: string;
  sign?: string;
}

// The v2 API answers with `code`/`msg`, older deployments with
// `StatusCode`/`StatusMessage`, so both spellings stay optional here.
interface FeishuResponse {
  code?: number;
  StatusCode?: number;
  msg?: string;
  StatusMessage?: string;
}

function readConfig(config: Record<string, unknown>): FeishuConfig {
  // The webhook token is the whole address of a Feishu bot; without one there is
  // nothing to post to and nothing to sign.
  if (!config || typeof config.token !== 'string' || !config.token) {
    throw new Error('notifier-feishu: token is required');
  }
  return {
    token: config.token,
    secret: typeof config.secret === 'string' ? config.secret : '',
    keyword: typeof config.keyword === 'string' ? config.keyword : '',
  };
}

function buildUrl(config: FeishuConfig): string {
  return ENDPOINT + host.crypto.urlEncode(config.token);
}

function withKeyword(text: string, keyword: string): string {
  if (!keyword) return text;
  // Feishu drops keyword-mode messages that do not contain the word.
  return text.indexOf(keyword) >= 0 ? text : keyword + '\n' + text;
}

function buildText(event: BangziEvent, keyword: string): string {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') {
    return withKeyword('Bangzi test notification: the Feishu channel is working.', keyword);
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
  return withKeyword(lines.join('\n'), keyword);
}

// A failed host call arrives as a GoError: its stack is the worker's internals, and its
// message quotes the URL it dialled — here the webhook token. Keep only what follows Go's
// `Post "..."` wrapper, and name the host, so the secret stays out of the record.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  return at === -1 ? message : message.slice(at + 3);
}

function send(event: BangziEvent, config: FeishuConfig): { ok: boolean } {
  const body: FeishuBody = {
    msg_type: 'text',
    content: { text: buildText(event, config.keyword) },
  };
  if (config.secret) {
    // Feishu expects whole seconds, as a string, and rejects stale timestamps.
    const timestamp = String(Math.floor(host.util.now() / 1000));
    body.timestamp = timestamp;
    body.sign = host.crypto.hmacSha256(config.secret, timestamp + '\n' + config.secret, 'base64');
  }

  let response: HostHttpResponse;
  try {
    response = host.http.post(buildUrl(config), {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-feishu: could not reach ' + ENDPOINT.split('/')[2] + ': ' + hostErrorReason(cause));
  }

  let result: FeishuResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('notifier-feishu: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  // The v2 API answers with `code`, older deployments with `StatusCode`.
  const code = result.code !== undefined ? result.code : result.StatusCode;
  if (code !== 0) {
    const message = result.msg || result.StatusMessage || 'unknown error';
    throw new Error('notifier-feishu: ' + message + ' (code ' + code + ')');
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
    return { ok: true, message: 'Feishu test message sent' };
  },
};

export = plugin;
