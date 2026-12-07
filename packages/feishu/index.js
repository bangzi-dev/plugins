// Feishu (Lark) custom bot notifier.
//
// Feishu's signature security setting does not sign the URL like DingTalk:
// the timestamp (in seconds) and the HMAC-SHA256 of "<timestamp>\n<secret>"
// travel in the JSON body next to the message.

const ENDPOINT = 'https://open.feishu.cn/open-apis/bot/v2/hook/';

function buildUrl(config) {
  return ENDPOINT + host.crypto.urlEncode(String(config.token));
}

function withKeyword(text, keyword) {
  if (!keyword) return text;
  // Feishu drops keyword-mode messages that do not contain the word.
  return text.indexOf(keyword) >= 0 ? text : keyword + '\n' + text;
}

function buildText(event, keyword) {
  const monitor = event.monitor || {};
  const check = event.check || {};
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

function send(event, config) {
  if (!config || !config.token) throw new Error('feishu: token is required');

  const body = {
    msg_type: 'text',
    content: { text: buildText(event, config.keyword ? String(config.keyword) : '') },
  };
  if (config.secret) {
    // Feishu expects whole seconds, as a string, and rejects stale timestamps.
    const timestamp = String(Math.floor(host.util.now() / 1000));
    body.timestamp = timestamp;
    body.sign = host.crypto.hmacSha256(String(config.secret), timestamp + '\n' + String(config.secret), 'base64');
  }

  const response = host.http.post(buildUrl(config), {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 8000,
  });

  let result;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('feishu: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  // The v2 API answers with `code`, older deployments with `StatusCode`.
  const code = result.code !== undefined ? result.code : result.StatusCode;
  if (code !== 0) {
    const message = result.msg || result.StatusMessage || 'unknown error';
    throw new Error('feishu: ' + message + ' (code ' + code + ')');
  }
  return { ok: true };
}

module.exports = {
  notify: function (event, config) {
    return send(event, config);
  },
  test: function (config) {
    send({ type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() }, config);
    return { ok: true, message: 'Feishu test message sent' };
  },
};
