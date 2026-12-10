// DingTalk group robot notifier.
//
// DingTalk offers two mutually exclusive robot security settings and this
// plugin switches between them on whether `secret` is filled in: signing mode
// appends a timestamp + HMAC-SHA256 signature to the webhook URL, keyword mode
// only has to make sure the keyword appears in the message body.
//
// This file is the source; `index.js` beside it is generated from it by
// scripts/build.js and is what the host loads. It stays CommonJS on purpose: the
// entry is evaluated as `new Function('module', 'exports', 'host', source)`, so
// an ESM `export` would make the bundler emit an `__esModule` marker that the
// plugin contract forbids.

// What this plugin reads out of the operator's configuration, all four fields
// always present. The host checks the raw object against manifest.json's
// configSchema before a call reaches the plugin, which is what lets one function
// at this boundary stand for the shape everywhere below it.
interface DingTalkConfig {
  accessToken: string;
  secret: string;
  keyword: string;
  atMobiles: string[];
}

// The only two fields of the send response this plugin reads.
interface DingTalkResponse {
  errcode?: number;
  errmsg?: string;
}

const ENDPOINT = 'https://oapi.dingtalk.com/robot/send';
const TITLE = 'Bangzi monitor alert';

function sign(secret: string, timestamp: string): string {
  // DingTalk signs "<timestamp>\n<secret>" with the secret as the HMAC key.
  return host.crypto.hmacSha256(secret, timestamp + '\n' + secret, 'base64');
}

function readConfig(config: Record<string, unknown>): DingTalkConfig {
  // The one rule the plugin enforces for itself: every DingTalk robot webhook is
  // its access token, and without one there is nothing to sign or post to.
  if (!config || typeof config.accessToken !== 'string' || !config.accessToken) {
    throw new Error('notifier-dingtalk: accessToken is required');
  }
  return {
    accessToken: config.accessToken,
    secret: typeof config.secret === 'string' ? config.secret : '',
    keyword: typeof config.keyword === 'string' ? config.keyword : '',
    atMobiles: Array.isArray(config.atMobiles) ? config.atMobiles.map(String) : [],
  };
}

function buildUrl(config: DingTalkConfig): string {
  let url = ENDPOINT + '?access_token=' + host.crypto.urlEncode(config.accessToken);
  if (config.secret) {
    const timestamp = String(host.util.now());
    url += '&timestamp=' + timestamp + '&sign=' + host.crypto.urlEncode(sign(config.secret, timestamp));
  }
  return url;
}

function withKeyword(text: string, keyword: string): string {
  if (!keyword) return text;
  // DingTalk silently drops keyword-mode messages that do not contain the word.
  return text.indexOf(keyword) >= 0 ? text : keyword + '\n' + text;
}

function buildText(event: BangziEvent, keyword: string): string {
  // Typed fallbacks, not empty objects: monitor and check are required by the
  // event contract, and `{}` would leave every field access below untyped.
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') {
    return withKeyword('Bangzi test notification: the DingTalk channel is working.', keyword);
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
// message quotes the URL it dialled — here the access token. Keep only what follows Go's
// `Post "..."` wrapper, and name the host, so the secret stays out of the record.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  return at === -1 ? message : message.slice(at + 3);
}

function send(event: BangziEvent, config: DingTalkConfig): { ok: boolean } {
  const body = {
    msgtype: 'markdown',
    markdown: { title: withKeyword(TITLE, config.keyword), text: buildText(event, config.keyword) },
    at: { atMobiles: config.atMobiles, isAtAll: false },
  };

  let response: HostHttpResponse;
  try {
    response = host.http.post(buildUrl(config), {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-dingtalk: could not reach ' + ENDPOINT.split('/')[2] + ': ' + hostErrorReason(cause));
  }

  let result: DingTalkResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('notifier-dingtalk: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.errcode !== 0) {
    throw new Error('notifier-dingtalk: ' + (result.errmsg || 'unknown error') + ' (errcode ' + result.errcode + ')');
  }
  return { ok: true };
}

// Typing the export against the notifier contract is the point of the file being
// TypeScript: a renamed or missing entry method fails the build instead of
// failing every delivery at runtime.
const plugin: BangziNotifierPlugin = {
  notify: function (event, config) {
    return send(event, readConfig(config));
  },
  test: function (config) {
    const event: BangziEvent = { type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() };
    send(event, readConfig(config));
    return { ok: true, message: 'DingTalk test message sent' };
  },
};

export = plugin;
