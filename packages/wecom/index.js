// WeCom (WeChat Work) group robot notifier.
//
// WeCom only accepts `mentioned_mobile_list` on text messages, so mentions are
// sent natively in text mode and rendered as plain "@<number>" lines in
// markdown mode. That keeps one configuration working in both modes instead of
// silently dropping the mention.

const ENDPOINT = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=';

function buildText(event) {
  const monitor = event.monitor || {};
  const check = event.check || {};
  if (event.type === 'test') {
    return 'Bangzi test notification: the WeCom channel is working.';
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

function send(event, config) {
  if (!config || !config.key) throw new Error('wecom: key is required');

  const mentioned = Array.isArray(config.mentionedMobiles) ? config.mentionedMobiles.map(String) : [];
  const text = buildText(event);
  let body;

  if (config.messageType === 'text') {
    body = { msgtype: 'text', text: { content: text, mentioned_mobile_list: mentioned } };
  } else {
    const content = mentioned.length ? text + '\n\n' + mentioned.map((m) => '@' + m).join(' ') : text;
    body = { msgtype: 'markdown', markdown: { content: content } };
  }

  const response = host.http.post(ENDPOINT + host.crypto.urlEncode(String(config.key)), {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 8000,
  });

  let result;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('wecom: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.errcode !== 0) {
    throw new Error('wecom: ' + (result.errmsg || 'unknown error') + ' (errcode ' + result.errcode + ')');
  }
  return { ok: true };
}

module.exports = {
  notify: function (event, config) {
    return send(event, config);
  },
  test: function (config) {
    send({ type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() }, config);
    return { ok: true, message: 'WeCom test message sent' };
  },
};
