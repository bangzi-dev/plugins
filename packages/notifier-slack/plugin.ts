// Slack incoming webhook notifier.
//
// One secret webhook URL accepts a JSON body. The plain `text` field is the
// fallback clients use where Block Kit does not render, so every message
// carries both the blocks and a complete text rendering. Slack answers
// errors in the body as often as in the status code — a 200 that does not
// say "ok" is a failure, not a delivery.

const WEBHOOK_HOST = 'hooks.slack.com';
const HEADER_LIMIT = 150;

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface SlackConfig {
  webhookUrl: string;
  channel: string;
}

interface SlackBody {
  text: string;
  blocks: Array<Record<string, unknown>>;
  channel?: string;
}

function readConfig(config: Record<string, unknown>): SlackConfig {
  // The webhook URL is the whole credential and lives in a password field.
  if (!config || typeof config.webhookUrl !== 'string' || !config.webhookUrl) {
    throw new Error('notifier-slack: webhookUrl is required');
  }
  return {
    webhookUrl: config.webhookUrl,
    channel: typeof config.channel === 'string' ? config.channel : '',
  };
}

function resolveWebhookUrl(config: SlackConfig): string {
  if (!/^https:\/\/hooks\.slack\.com\/services\/[\w/-]+$/.test(config.webhookUrl)) {
    throw new Error('notifier-slack: webhookUrl is not a Slack incoming webhook URL');
  }
  return config.webhookUrl;
}

function buildTitle(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  if (event.type === 'test') return 'Bangzi test notification';
  if (event.type === 'down') return '🔴 DOWN: ' + monitor.name + ' is unreachable';
  return '🟢 RECOVERED: ' + monitor.name + ' is back up';
}

// The detail lines only, without the title: the header block shows the
// title, so repeating it in the section would print it twice.
function buildDetails(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') {
    return 'The Slack channel is working.';
  }

  const lines: string[] = [];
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

function buildText(event: BangziEvent): string {
  const details = buildDetails(event);
  return details ? buildTitle(event) + '\n' + details : buildTitle(event);
}

// Truncate to a character limit without splitting a surrogate pair
// at the cut.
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

function escapeMrkdwn(text: string): string {
  // Monitor names, URLs and errors are operator data, not Slack markup:
  // escape the three characters mrkdwn treats specially.
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// A failed host call arrives as a GoError: its stack is the worker's internals, and its
// message quotes the URL it dialled — here the webhook secret. Keep only what follows Go's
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

function send(event: BangziEvent, config: SlackConfig): { ok: boolean } {
  const text = buildText(event);
  // Slack caps a section block's text at 3000 characters; the plain-text
  // fallback carries the full rendering. Escape before truncating so the
  // limit applies to the bytes Slack actually receives.
  const sectionText = truncate(escapeMrkdwn(buildDetails(event)), 3000);
  const body: SlackBody = {
    text: text,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: truncate(buildTitle(event), HEADER_LIMIT) } },
      { type: 'section', text: { type: 'mrkdwn', text: sectionText } },
    ],
  };
  // Legacy incoming webhooks honour a channel override; app-installed
  // webhooks ignore it, so it is sent only when configured.
  if (config.channel) body.channel = config.channel;

  let response: HostHttpResponse;
  try {
    response = host.http.post(resolveWebhookUrl(config), {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-slack: could not reach ' + WEBHOOK_HOST + ': ' + hostErrorReason(cause));
  }

  if (response.status < 200 || response.status > 299 || response.body.trim() !== 'ok') {
    throw new Error('notifier-slack: ' + (response.body.trim() || 'unknown error') + ' (HTTP ' + response.status + ')');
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
    return { ok: true, message: 'Slack test message sent' };
  },
};

export = plugin;
