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
}

function readConfig(config: Record<string, unknown>): DiscordConfig {
  // The webhook URL is the whole credential — id and token in one string —
  // so it is kept in a password field and never echoed into an error.
  if (!config || typeof config.webhookUrl !== 'string' || !config.webhookUrl) {
    throw new Error('discord: webhookUrl is required');
  }
  return {
    webhookUrl: config.webhookUrl,
    username: typeof config.username === 'string' ? config.username : '',
    avatarUrl: typeof config.avatarUrl === 'string' ? config.avatarUrl : '',
  };
}

function resolveWebhookUrl(config: DiscordConfig): string {
  // Accept the URL exactly as Discord copies it, with or without ?wait=true.
  const url = config.webhookUrl.replace(/[?#].*$/, '');
  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(url)) {
    throw new Error('discord: webhookUrl is not a Discord webhook URL');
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
function truncate(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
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
  return at === -1 ? message : message.slice(at + 3);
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
    throw new Error('discord: could not reach ' + WEBHOOK_HOSTS[0] + ': ' + hostErrorReason(cause));
  }

  // Discord answers 204 with an empty body for a delivered webhook.
  if (response.status >= 200 && response.status < 300) {
    return { ok: true };
  }
  let detail = response.body;
  try {
    const result = JSON.parse(response.body) as DiscordError;
    detail = result.message || detail;
    if (result.code !== undefined) detail += ' (code ' + result.code + ')';
  } catch (err) {
    // A non-JSON error body is reported as-is below.
  }
  throw new Error('discord: ' + detail + ' (HTTP ' + response.status + ')');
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
