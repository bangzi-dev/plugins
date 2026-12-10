// Discord webhook notifier.
//
// A Discord incoming webhook is one secret URL that accepts a JSON body.
// Alerts ride in a single embed so the channel stays readable in a busy
// server; `username`/`avatar_url` are optional overrides the webhook allows.

const WEBHOOK_HOSTS = ['discord.com', 'discordapp.com'];

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface DiscordConfig {
  webhookUrl: string;
  username: string;
  avatarUrl: string;
}

interface DiscordEmbed {
  title: string;
  description: string;
  color: number;
  timestamp?: string;
}

interface DiscordBody {
  embeds: DiscordEmbed[];
  username?: string;
  avatar_url?: string;
}

interface DiscordError {
  message?: string;
  code?: number;
  // Discord's field-level validation errors, nested under `_errors` lists.
  errors?: unknown;
}

// The first nested error message in Discord's `errors` tree, e.g. the one
// naming the field a 400 was actually about; undefined when there is none.
function firstErrorMessage(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const list = record._errors;
  if (Array.isArray(list)) {
    for (const item of list) {
      if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).message === 'string') {
        return (item as Record<string, unknown>).message as string;
      }
    }
  }
  for (const key of Object.keys(record)) {
    const found = firstErrorMessage(record[key]);
    if (found) return found;
  }
  return undefined;
}

function readConfig(config: Record<string, unknown>): DiscordConfig {
  // The webhook URL is the whole credential — id and token in one string —
  // so it is kept in a password field and never echoed into an error.
  if (!config || typeof config.webhookUrl !== 'string' || !config.webhookUrl) {
    throw new Error('notifier-discord: webhookUrl is required');
  }
  const username = typeof config.username === 'string' ? config.username : '';
  // Discord rejects webhook usernames over 80 characters or containing
  // "discord"/"clyde" — fail here with our own sentence instead of a 400.
  if (username.length > 80) throw new Error('notifier-discord: username must be 80 characters or fewer');
  if (/discord|clyde/i.test(username)) {
    throw new Error('notifier-discord: username must not contain "discord" or "clyde"');
  }
  return {
    webhookUrl: config.webhookUrl,
    username: username,
    avatarUrl: typeof config.avatarUrl === 'string' ? config.avatarUrl : '',
  };
}

function resolveWebhookUrl(config: DiscordConfig): string {
  // Accept the URL exactly as Discord copies it, with or without ?wait=true.
  const url = config.webhookUrl.replace(/[?#].*$/, '');
  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(url)) {
    throw new Error('notifier-discord: webhookUrl is not a Discord webhook URL');
  }
  return url;
}

function buildText(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') {
    return 'The Discord channel is working.';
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
  return lines.join('\n');
}

// Discord caps embed titles at 256 characters and descriptions at 4096;
// a long monitor name or error must truncate rather than fail the delivery.
// Truncation counts UTF-16 units but never splits a surrogate pair.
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

function buildEmbed(event: BangziEvent): DiscordEmbed {
  const monitor: BangziMonitor = event.monitor || {};
  if (event.type === 'test') {
    return { title: 'Bangzi test notification', description: truncate(buildText(event), 4096), color: 3447003, timestamp: event.occurredAt };
  }
  if (event.type === 'down') {
    return {
      title: truncate('🔴 DOWN: ' + monitor.name + ' is unreachable', 256),
      description: truncate(buildText(event), 4096),
      color: 15158332,
      timestamp: event.occurredAt,
    };
  }
  return {
    title: truncate('🟢 RECOVERED: ' + monitor.name + ' is back up', 256),
    description: truncate(buildText(event), 4096),
    color: 3066993,
    timestamp: event.occurredAt,
  };
}

// A failed host call arrives as a GoError: its stack is the worker's internals, and its
// message quotes the URL it dialled — here the webhook token. Keep only what follows Go's
// `Post "..."` wrapper, and name the host, so the secret stays out of the record.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  if (at >= 0) return message.slice(at + 3);
  // No Go wrapper to strip: scrub any URL rather than echo one back,
  // since a URL here can carry a credential or a replayable signature.
  return message.replace(/https?:\/\/\S+/g, '<url>');
}

function send(event: BangziEvent, config: DiscordConfig): { ok: boolean } {
  const body: DiscordBody = { embeds: [buildEmbed(event)] };
  if (config.username) body.username = config.username;
  if (config.avatarUrl) body.avatar_url = config.avatarUrl;

  let response: HostHttpResponse;
  try {
    response = host.http.post(resolveWebhookUrl(config), {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-discord: could not reach ' + WEBHOOK_HOSTS[0] + ': ' + hostErrorReason(cause));
  }

  // Discord answers 204 with an empty body for a delivered webhook.
  if (response.status >= 200 && response.status < 300) {
    return { ok: true };
  }
  let detail = response.body.trim() || 'unknown error';
  try {
    const result = JSON.parse(response.body) as DiscordError;
    detail = result.message || detail;
    const field = firstErrorMessage(result.errors);
    if (field) detail += ': ' + field;
    if (result.code !== undefined) detail += ' (code ' + result.code + ')';
  } catch (err) {
    // A non-JSON error body is reported as-is below.
  }
  throw new Error('notifier-discord: ' + detail + ' (HTTP ' + response.status + ')');
}

const plugin: BangziNotifierPlugin = {
  notify: function (event, config) {
    return send(event, readConfig(config));
  },
  test: function (config) {
    const event: BangziEvent = { type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() };
    send(event, readConfig(config));
    return { ok: true, message: 'Discord test message sent' };
  },
};

export = plugin;
