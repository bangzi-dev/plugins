// DingTalk group robot notifier.
//
// DingTalk offers two mutually exclusive robot security settings and this
// plugin switches between them on whether `secret` is filled in: signing mode
// appends a timestamp + HMAC-SHA256 signature to the webhook URL, keyword mode
// only has to make sure the keyword appears in the message body.

const ENDPOINT = 'https://oapi.dingtalk.com/robot/send';
const TITLE = 'Bangzi monitor alert';

function sign(secret, timestamp) {
  // DingTalk signs "<timestamp>\n<secret>" with the secret as the HMAC key.
  return host.crypto.hmacSha256(secret, timestamp + '\n' + secret, 'base64');
}

function buildUrl(config) {
  let url = ENDPOINT + '?access_token=' + host.crypto.urlEncode(String(config.accessToken));
  if (config.secret) {
    const timestamp = String(host.util.now());
    url += '&timestamp=' + timestamp + '&sign=' + host.crypto.urlEncode(sign(String(config.secret), timestamp));
  }
  return url;
}

function withKeyword(text, keyword) {
  if (!keyword) return text;
  // DingTalk silently drops keyword-mode messages that do not contain the word.
  return text.indexOf(keyword) >= 0 ? text : keyword + '\n' + text;
}

function buildText(event, keyword) {
  const monitor = event.monitor || {};
  const check = event.check || {};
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

function send(event, config) {
  if (!config || !config.accessToken) throw new Error('dingtalk: accessToken is required');

  const keyword = config.keyword ? String(config.keyword) : '';
  const atMobiles = Array.isArray(config.atMobiles) ? config.atMobiles.map(String) : [];
  const body = {
    msgtype: 'markdown',
    markdown: { title: withKeyword(TITLE, keyword), text: buildText(event, keyword) },
    at: { atMobiles: atMobiles, isAtAll: false },
  };

  const response = host.http.post(buildUrl(config), {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 8000,
  });

  let result;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('dingtalk: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.errcode !== 0) {
    throw new Error('dingtalk: ' + (result.errmsg || 'unknown error') + ' (errcode ' + result.errcode + ')');
  }
  return { ok: true };
}

module.exports = {
  notify: function (event, config) {
    return send(event, config);
  },
  test: function (config) {
    send({ type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() }, config);
    return { ok: true, message: 'DingTalk test message sent' };
  },
};
