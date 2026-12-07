// ServerChan (Server酱) notifier.
//
// ServerChan's Turbot endpoint takes a title plus a markdown body (`desp`) and
// fans the message out to whatever channels the account has bound.

const ENDPOINT = 'https://sctapi.ftqq.com/';

function buildTitle(event, config) {
  if (config.title) return String(config.title);
  const monitor = event.monitor || {};
  if (event.type === 'test') return 'Bangzi test notification';
  if (event.type === 'down') return '🔴 DOWN: ' + monitor.name;
  return '🟢 RECOVERED: ' + monitor.name;
}

function buildDesp(event) {
  const monitor = event.monitor || {};
  const check = event.check || {};
  if (event.type === 'test') {
    return 'The ServerChan channel is working.';
  }

  const lines = [];
  if (monitor.url) lines.push('**URL**: ' + monitor.url);
  if (check.statusCode) lines.push('**Status code**: ' + check.statusCode);
  if (check.latencyMs !== null && check.latencyMs !== undefined) lines.push('**Latency**: ' + check.latencyMs + 'ms');
  if (check.error) lines.push('**Error**: ' + check.error);
  if (event.incident && event.incident.consecutiveFailures !== undefined) {
    lines.push('**Consecutive failures**: ' + event.incident.consecutiveFailures);
  }
  if (event.probe) lines.push('**Probe**: ' + event.probe);
  if (event.occurredAt) lines.push('**Time**: ' + event.occurredAt);
  return lines.join('\n\n');
}

function send(event, config) {
  if (!config || !config.sendKey) throw new Error('serverchan: sendKey is required');

  const body = { title: buildTitle(event, config), desp: buildDesp(event) };
  const url = ENDPOINT + host.crypto.urlEncode(String(config.sendKey)) + '.send';
  const response = host.http.post(url, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 8000,
  });

  let result;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('serverchan: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.code !== 0) {
    throw new Error('serverchan: ' + (result.message || 'unknown error') + ' (code ' + result.code + ')');
  }
  return { ok: true };
}

module.exports = {
  notify: function (event, config) {
    return send(event, config);
  },
  test: function (config) {
    send({ type: 'test', monitor: {}, check: {}, occurredAt: new Date().toISOString() }, config);
    return { ok: true, message: 'ServerChan test message sent' };
  },
};
