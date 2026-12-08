// Telegram Bot API notifier.
//
// Telegram's sendMessage takes the bot token in the URL path and everything
// else in a JSON body, so this plugin is a thin, explicit wrapper.

const API = 'https://api.telegram.org';

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface TelegramConfig {
  botToken: string;
  chatId: string;
  parseMode: string;
}

// The per-event chat override this plugin honours. Nothing in bangzi sends it
// today — it is the plugin's own extension point for one bot fanning out to
// several chats, so it is declared here instead of claimed in the host contract.
interface TelegramEvent extends BangziEvent {
  chatIdOverride?: string | number;
}

interface TelegramBody {
  chat_id: string | number;
  text: string;
  parse_mode?: string;
}

interface TelegramResponse {
  ok?: boolean;
  description?: string;
}

function readConfig(config: Record<string, unknown>): TelegramConfig {
  if (!config || typeof config.botToken !== 'string' || !config.botToken) {
    throw new Error('telegram: botToken is required');
  }
  return {
    botToken: config.botToken,
    chatId: typeof config.chatId === 'string' ? config.chatId : String(config.chatId || ''),
    parseMode: typeof config.parseMode === 'string' ? config.parseMode : '',
  };
}

function buildText(event: BangziEvent): string {
  const monitor: BangziMonitor = event.monitor || {};
  const check: BangziCheck = event.check || {};
  if (event.type === 'test') {
    return 'Bangzi test notification: the Telegram channel is working.';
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

function resolveChatId(config: TelegramConfig, event: TelegramEvent): string | number {
  // A per-event override lets one bot fan out to different chats.
  const raw = event && event.chatIdOverride ? event.chatIdOverride : config.chatId;
  const value = String(raw);
  // Telegram wants a number for numeric chats and a string for @usernames.
  return /^-?\d+$/.test(value) ? Number(value) : value;
}

function send(event: TelegramEvent, config: TelegramConfig): { ok: boolean } {
  if (!config.chatId && !(event && event.chatIdOverride)) throw new Error('telegram: chatId is required');

  const body: TelegramBody = { chat_id: resolveChatId(config, event), text: buildText(event) };
  if (config.parseMode && config.parseMode !== 'none') body.parse_mode = config.parseMode;

  const response = host.http.post(API + '/bot' + config.botToken + '/sendMessage', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 8000,
  });

  let result: TelegramResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('telegram: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.ok !== true) {
    throw new Error('telegram: ' + (result.description || 'unknown error') + ' (HTTP ' + response.status + ')');
  }
  return { ok: true };
}

const plugin: BangziNotifierPlugin = {
  notify: function (event, config) {
    return send(event, readConfig(config));
  },
  test: function (config) {
    const event: TelegramEvent = { type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() };
    send(event, readConfig(config));
    return { ok: true, message: 'Telegram test message sent' };
  },
};

export = plugin;
