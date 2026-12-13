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
// How a message @-mentions people, mirroring Uptime Kuma's DingDing
// notification: nobody, everyone, an explicit mobile list, or an explicit
// DingTalk user-id list. Only one mode applies per message. The internal
// `specify-both` exists only for inferring legacy configs (see below).
type Mentioning = 'nobody' | 'everyone' | 'specify-mobiles' | 'specify-users' | 'specify-both';

interface DingTalkAt {
  atMobiles: string[];
  atUserIds: string[];
  isAtAll: boolean;
}

interface DingTalkConfig {
  accessToken: string;
  secret: string;
  keyword: string;
  mentioning: Mentioning;
  atMobiles: string[];
  atUserIds: string[];
}

// Mainland mobile numbers only, the same check Uptime Kuma applies before
// accepting an entry into its mention list.
const MOBILE_PATTERN = /^1[3-9]\d{9}$/;

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen: string[] = [];
  for (const item of value) {
    const trimmed = String(item).trim();
    if (trimmed && seen.indexOf(trimmed) < 0) seen.push(trimmed);
  }
  return seen;
}

function resolveMentioning(config: Record<string, unknown>, atMobiles: string[], atUserIds: string[]): Mentioning {
  const declared = config.mentioning;
  if (declared === 'nobody' || declared === 'everyone' || declared === 'specify-mobiles' || declared === 'specify-users') {
    return declared;
  }
  if (declared !== undefined && declared !== null && declared !== '') {
    throw new Error('notifier-dingtalk: unknown mentioning mode');
  }
  // Configs saved before Mentioning existed carry only the lists. Before this
  // field existed both lists went into the at block together, so a legacy
  // config mentioning both kinds keeps mentioning both.
  if (atMobiles.length > 0 && atUserIds.length > 0) return 'specify-both';
  if (atMobiles.length > 0) return 'specify-mobiles';
  if (atUserIds.length > 0) return 'specify-users';
  return 'nobody';
}

function buildAt(config: DingTalkConfig): DingTalkAt {
  if (config.mentioning === 'everyone') return { atMobiles: [], atUserIds: [], isAtAll: true };
  if (config.mentioning === 'specify-mobiles' || config.mentioning === 'specify-both') {
    if (config.atMobiles.length === 0) throw new Error('notifier-dingtalk: a mobile number to @ is required in specify-mobiles mode');
    for (const mobile of config.atMobiles) {
      if (!MOBILE_PATTERN.test(mobile)) {
        throw new Error('notifier-dingtalk: invalid mobile number to @');
      }
    }
  }
  if (config.mentioning === 'specify-users' || config.mentioning === 'specify-both') {
    if (config.atUserIds.length === 0) throw new Error('notifier-dingtalk: a user ID to @ is required in specify-users mode');
  }
  if (config.mentioning === 'specify-mobiles') return { atMobiles: config.atMobiles, atUserIds: [], isAtAll: false };
  if (config.mentioning === 'specify-users') return { atMobiles: [], atUserIds: config.atUserIds, isAtAll: false };
  if (config.mentioning === 'specify-both') return { atMobiles: config.atMobiles, atUserIds: config.atUserIds, isAtAll: false };
  return { atMobiles: [], atUserIds: [], isAtAll: false };
}

// The at block alone does not render a mention in every client, so the
// targets are also spelled out in the body, as Uptime Kuma does.
function mentionSuffix(at: DingTalkAt): string {
  if (at.isAtAll) return '\n@所有人';
  const targets = at.atMobiles.concat(at.atUserIds);
  return targets.length > 0 ? '\n' + targets.map((t) => '@' + t).join(' ') : '';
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
  const atMobiles = stringList(config.atMobiles);
  const atUserIds = stringList(config.atUserIds);
  return {
    accessToken: config.accessToken,
    secret: typeof config.secret === 'string' ? config.secret : '',
    keyword: typeof config.keyword === 'string' ? config.keyword : '',
    mentioning: resolveMentioning(config, atMobiles, atUserIds),
    atMobiles,
    atUserIds,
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
  const at = buildAt(config);
  const suffix = mentionSuffix(at);
  const body = {
    msgtype: 'markdown',
    markdown: { title: withKeyword(TITLE, config.keyword), text: withKeyword(buildText(event, config.keyword) + suffix, config.keyword) },
    at,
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
