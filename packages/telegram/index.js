// Telegram Bot API notifier.
//
// Telegram's sendMessage takes the bot token in the URL path and everything
// else in a JSON body, so this plugin is a thin, explicit wrapper.

const API = 'https://api.telegram.org';

function buildText(event) {
  const monitor = event.monitor || {};
  const check = event.check || {};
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

function resolveChatId(config, event) {
  // A per-event override lets one bot fan out to different chats.
  const raw = event && event.chatIdOverride ? event.chatIdOverride : config.chatId;
  const value = String(raw);
  // Telegram wants a number for numeric chats and a string for @usernames.
  return /^-?\d+$/.test(value) ? Number(value) : value;
}

function send(event, config) {
  if (!config || !config.botToken) throw new Error('telegram: botToken is required');
  if (!config.chatId && !(event && event.chatIdOverride)) throw new Error('telegram: chatId is required');

  const body = { chat_id: resolveChatId(config, event), text: buildText(event) };
  if (config.parseMode && config.parseMode !== 'none') body.parse_mode = String(config.parseMode);

  const response = host.http.post(API + '/bot' + String(config.botToken) + '/sendMessage', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 8000,
  });

  let result;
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

module.exports = {
  notify: function (event, config) {
    return send(event, config);
  },
  test: function (config) {
    send({ type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() }, config);
    return { ok: true, message: 'Telegram test message sent' };
  },
};
