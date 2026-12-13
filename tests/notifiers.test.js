'use strict';

const { test, expect, describe } = require('bun:test');
const nodeCrypto = require('node:crypto');
const path = require('node:path');

const { createMockHost, loadPlugin } = require('@bangzi-dev/devkit/mock-host');

const PACKAGES = path.join(__dirname, '..', 'packages');
const NOW = 1700000000000;

const EVENT = {
  type: 'down',
  monitor: { id: 'm1', name: 'API', url: 'https://api.example.com', kind: 'http' },
  check: { status: 'down', latencyMs: 1234, statusCode: 502, error: 'bad gateway' },
  incident: { startedAt: '2026-12-08T00:00:00Z', consecutiveFailures: 3 },
  occurredAt: '2026-12-08T00:00:00Z',
  probe: 'shanghai',
};

function setup(id, options) {
  const host = createMockHost(Object.assign({ now: () => NOW }, options));
  const { plugin } = loadPlugin(path.join(PACKAGES, id), host);
  return { host: host, plugin: plugin };
}

function ok(body) {
  return { http: { responses: [{ status: 200, body: body }] } };
}

function request(host) {
  expect(host.mock.requests.length).toBe(1);
  return host.mock.requests[0];
}

describe('notifier-dingtalk', () => {
  test('signing mode signs the URL and posts markdown', () => {
    const { host, plugin } = setup('notifier-dingtalk', ok('{"errcode":0,"errmsg":"ok"}'));
    const result = plugin.notify(EVENT, { accessToken: 'TOKEN', secret: 'SEC', atMobiles: ['13800000000'] });
    expect(result).toEqual({ ok: true });

    const req = request(host);
    expect(req.method).toBe('POST');
    expect(req.headers['Content-Type']).toBe('application/json');
    expect(req.timeoutMs).toBe(8000);

    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe('https://oapi.dingtalk.com/robot/send');
    expect(url.searchParams.get('access_token')).toBe('TOKEN');
    expect(url.searchParams.get('timestamp')).toBe('1700000000000');

    const expected = nodeCrypto.createHmac('sha256', 'SEC').update('1700000000000\nSEC').digest('base64');
    expect(url.searchParams.get('sign')).toBe(expected);
    expect(req.url).toContain('sign=' + encodeURIComponent(expected));

    const body = JSON.parse(req.body);
    expect(body.msgtype).toBe('markdown');
    expect(body.at).toEqual({ atMobiles: ['13800000000'], atUserIds: [], isAtAll: false });
    expect(body.markdown.text).toContain('@13800000000');
    expect(body.markdown.text).toContain('DOWN: API is unreachable');
    expect(body.markdown.text).toContain('https://api.example.com');
    expect(body.markdown.text).toContain('502');
    expect(body.markdown.text).toContain('bad gateway');
    expect(body.markdown.text).toContain('Consecutive failures: 3');
    expect(body.markdown.text).toContain('shanghai');
  });

  test('keyword mode sends no signature and prefixes the keyword', () => {
    const { host, plugin } = setup('notifier-dingtalk', ok('{"errcode":0}'));
    plugin.notify(EVENT, { accessToken: 'TOKEN', keyword: '监控' });

    const req = request(host);
    expect(req.url).toBe('https://oapi.dingtalk.com/robot/send?access_token=TOKEN');
    const body = JSON.parse(req.body);
    expect(body.markdown.text.indexOf('监控')).toBe(0);
    expect(body.markdown.title.indexOf('监控')).toBe(0);
    expect(body.at.atMobiles).toEqual([]);
    expect(body.at).toEqual({ atMobiles: [], atUserIds: [], isAtAll: false });
  });

  test('mentioning everyone sets isAtAll and spells it out', () => {
    const { host, plugin } = setup('notifier-dingtalk', ok('{"errcode":0}'));
    plugin.notify(EVENT, { accessToken: 'TOKEN', mentioning: 'everyone', atMobiles: ['13800000000'] });
    const body = JSON.parse(request(host).body);
    expect(body.at).toEqual({ atMobiles: [], atUserIds: [], isAtAll: true });
    expect(body.markdown.text).toContain('@所有人');
  });

  test('mentioning specific users uses atUserIds, not mobiles', () => {
    const { host, plugin } = setup('notifier-dingtalk', ok('{"errcode":0}'));
    plugin.notify(EVENT, { accessToken: 'TOKEN', mentioning: 'specify-users', atUserIds: ['user1', ' user1 ', 'user2'], atMobiles: ['13800000000'] });
    const body = JSON.parse(request(host).body);
    expect(body.at).toEqual({ atMobiles: [], atUserIds: ['user1', 'user2'], isAtAll: false });
    expect(body.markdown.text).toContain('@user1 @user2');
  });

  test('specify-mobiles validates mainland numbers and dedupes', () => {
    const bad = setup('notifier-dingtalk', ok('{"errcode":0}'));
    expect(() => bad.plugin.notify(EVENT, { accessToken: 'TOKEN', mentioning: 'specify-mobiles', atMobiles: ['12345'] })).toThrow(/invalid mobile number/);
    const { host, plugin } = setup('notifier-dingtalk', ok('{"errcode":0}'));
    plugin.notify(EVENT, { accessToken: 'TOKEN', mentioning: 'specify-mobiles', atMobiles: ['13800000000', ' 13800000000 '] });
    expect(JSON.parse(request(host).body).at.atMobiles).toEqual(['13800000000']);
  });

  test('a legacy config with both lists mentions both, and null mode takes the legacy path', () => {
    const { host, plugin } = setup('notifier-dingtalk', ok('{"errcode":0}'));
    plugin.notify(EVENT, { accessToken: 'TOKEN', mentioning: null, atMobiles: ['13800000000'], atUserIds: ['user1'] });
    expect(JSON.parse(request(host).body).at).toEqual({ atMobiles: ['13800000000'], atUserIds: ['user1'], isAtAll: false });
  });

  test('a list mode with an empty list throws instead of silently mentioning nobody', () => {
    const { plugin } = setup('notifier-dingtalk', ok('{"errcode":0}'));
    expect(() => plugin.notify(EVENT, { accessToken: 'TOKEN', mentioning: 'specify-mobiles', atMobiles: [] })).toThrow(/required in specify-mobiles mode/);
    expect(() => plugin.notify(EVENT, { accessToken: 'TOKEN', mentioning: 'specify-users', atUserIds: ['  '] })).toThrow(/required in specify-users mode/);
  });

  test('an unknown mentioning mode throws', () => {
    const { plugin } = setup('notifier-dingtalk', ok('{"errcode":0}'));
    expect(() => plugin.notify(EVENT, { accessToken: 'TOKEN', mentioning: 'somebody' })).toThrow(/unknown mentioning mode/);
  });

  test('a DingTalk error code throws', () => {
    const { plugin } = setup('notifier-dingtalk', ok('{"errcode":310000,"errmsg":"keywords not found"}'));
    expect(() => plugin.notify(EVENT, { accessToken: 'TOKEN' })).toThrow(/keywords not found/);
  });

  test('test() sends a test message', () => {
    const { host, plugin } = setup('notifier-dingtalk', ok('{"errcode":0}'));
    const result = plugin.test({ accessToken: 'TOKEN' });
    expect(result.ok).toBe(true);
    expect(typeof result.message).toBe('string');
    expect(JSON.parse(request(host).body).markdown.text).toContain('test notification');
  });

  test('the host whitelist is enforced', () => {
    const { plugin } = setup('notifier-dingtalk', { network: ['example.com'], http: { responses: [{ status: 200, body: '{}' }] } });
    expect(() => plugin.notify(EVENT, { accessToken: 'TOKEN' })).toThrow(/permissions.network/);
  });
});

describe('notifier-feishu', () => {
  test('signature and text payload', () => {
    const { host, plugin } = setup('notifier-feishu', ok('{"code":0,"msg":"success"}'));
    plugin.notify(EVENT, { token: 'HOOKTOKEN', secret: 'SEC' });

    const req = request(host);
    expect(req.url).toBe('https://open.feishu.cn/open-apis/bot/v2/hook/HOOKTOKEN');

    const body = JSON.parse(req.body);
    expect(body.msg_type).toBe('text');
    expect(body.timestamp).toBe('1700000000');
    expect(body.sign).toBe(nodeCrypto.createHmac('sha256', 'SEC').update('1700000000\nSEC').digest('base64'));
    expect(body.content.text).toContain('DOWN: API is unreachable');
  });

  test('the legacy StatusCode response is accepted', () => {
    const { plugin } = setup('notifier-feishu', ok('{"StatusCode":0,"StatusMessage":"success"}'));
    expect(plugin.notify(EVENT, { token: 'HOOKTOKEN' })).toEqual({ ok: true });
  });

  test('a non-zero code throws', () => {
    const { plugin } = setup('notifier-feishu', ok('{"code":19021,"msg":"sign match fail"}'));
    expect(() => plugin.notify(EVENT, { token: 'HOOKTOKEN', secret: 'SEC' })).toThrow(/sign match fail/);
  });
});

describe('notifier-wecom', () => {
  test('markdown payload by default', () => {
    const { host, plugin } = setup('notifier-wecom', ok('{"errcode":0,"errmsg":"ok"}'));
    plugin.notify(EVENT, { key: 'KEY' });

    const req = request(host);
    expect(req.url).toBe('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=KEY');
    const body = JSON.parse(req.body);
    expect(body.msgtype).toBe('markdown');
    expect(body.markdown.content).toContain('DOWN: API is unreachable');
  });

  test('text mode carries the mention list', () => {
    const { host, plugin } = setup('notifier-wecom', ok('{"errcode":0}'));
    plugin.notify(EVENT, { key: 'KEY', messageType: 'text', mentionedMobiles: ['13800000000'] });

    const body = JSON.parse(request(host).body);
    expect(body.msgtype).toBe('text');
    expect(body.text.mentioned_mobile_list).toEqual(['13800000000']);
  });

  test('markdown mode renders mentions as text', () => {
    const { host, plugin } = setup('notifier-wecom', ok('{"errcode":0}'));
    plugin.notify(EVENT, { key: 'KEY', mentionedMobiles: ['13800000000'] });
    expect(JSON.parse(request(host).body).markdown.content).toContain('@13800000000');
  });

  test('a non-zero errcode throws', () => {
    const { plugin } = setup('notifier-wecom', ok('{"errcode":93000,"errmsg":"invalid webhook url"}'));
    expect(() => plugin.notify(EVENT, { key: 'KEY' })).toThrow(/invalid webhook url/);
  });
});

describe('notifier-serverchan', () => {
  test('posts title and desp to the SendKey endpoint', () => {
    const { host, plugin } = setup('notifier-serverchan', ok('{"code":0,"message":""}'));
    plugin.notify(EVENT, { sendKey: 'SCT123' });

    const req = request(host);
    expect(req.url).toBe('https://sctapi.ftqq.com/SCT123.send');
    const body = JSON.parse(req.body);
    expect(body.title).toContain('DOWN: API');
    expect(body.desp).toContain('https://api.example.com');
    expect(body.desp).toContain('bad gateway');
  });

  test('a non-zero code throws', () => {
    const { plugin } = setup('notifier-serverchan', ok('{"code":40001,"message":"bad pushkey"}'));
    expect(() => plugin.notify(EVENT, { sendKey: 'SCT123' })).toThrow(/bad pushkey/);
  });
});

describe('notifier-bark', () => {
  test('pushes to the default server', () => {
    const { host, plugin } = setup('notifier-bark', ok('{"code":200,"message":"success"}'));
    plugin.notify(EVENT, { deviceKey: 'DEVKEY', group: 'ops' });

    const req = request(host);
    expect(req.url).toBe('https://api.day.app/push');
    const body = JSON.parse(req.body);
    expect(body.device_key).toBe('DEVKEY');
    expect(body.group).toBe('ops');
    expect(body.title).toContain('DOWN: API');
    expect(body.body).toContain('bad gateway');
  });

  test('a self-hosted server on another domain is refused', () => {
    const { plugin } = setup('notifier-bark', ok('{"code":200}'));
    expect(() => plugin.notify(EVENT, { deviceKey: 'DEVKEY', server: 'https://bark.example.com' })).toThrow(
      /outside the plugin network permissions/
    );
  });

  test('a *.day.app host is accepted', () => {
    const { host, plugin } = setup('notifier-bark', ok('{"code":200}'));
    plugin.notify(EVENT, { deviceKey: 'DEVKEY', server: 'https://push.day.app/' });
    expect(request(host).url).toBe('https://push.day.app/push');
  });
});

describe('notifier-telegram', () => {
  test('numeric chat ids are sent as numbers', () => {
    const { host, plugin } = setup('notifier-telegram', ok('{"ok":true,"result":{"message_id":1}}'));
    plugin.notify(EVENT, { botToken: '123456:ABC-DEF', chatId: '-1001234567890' });

    const req = request(host);
    expect(req.url).toBe('https://api.telegram.org/bot123456:ABC-DEF/sendMessage');
    const body = JSON.parse(req.body);
    expect(body.chat_id).toBe(-1001234567890);
    expect(body.text).toContain('DOWN: API is unreachable');
    expect(body.parse_mode).toBeUndefined();
  });

  test('parse mode and @username chat ids', () => {
    const { host, plugin } = setup('notifier-telegram', ok('{"ok":true}'));
    plugin.notify(EVENT, { botToken: 'T', chatId: '@bangzi_status', parseMode: 'Markdown' });
    const body = JSON.parse(request(host).body);
    expect(body.chat_id).toBe('@bangzi_status');
    expect(body.parse_mode).toBe('Markdown');
  });

  test('a Telegram error throws', () => {
    const { plugin } = setup('notifier-telegram', {
      http: { responses: [{ status: 400, body: '{"ok":false,"description":"chat not found"}' }] },
    });
    expect(() => plugin.notify(EVENT, { botToken: 'T', chatId: '1' })).toThrow(/chat not found/);
  });
});

describe('notifier-resend', () => {
  test('posts a Resend-shaped body with a bearer token', () => {
    const { host, plugin } = setup('notifier-resend', { http: { responses: [{ status: 200, body: '{"id":"abc"}' }] } });
    plugin.notify(EVENT, {
      apiKey: 're_123',
      from: 'Bangzi <alerts@example.com>',
      to: 'ops@example.com, oncall@example.com',
    });

    const req = request(host);
    expect(req.url).toBe('https://api.resend.com/emails');
    expect(req.headers.Authorization).toBe('Bearer re_123');
    expect(req.headers['Content-Type']).toBe('application/json');

    const body = JSON.parse(req.body);
    expect(body.from).toBe('Bangzi <alerts@example.com>');
    expect(body.to).toEqual(['ops@example.com', 'oncall@example.com']);
    expect(body.subject).toContain('DOWN: API');
    expect(body.text).toContain('bad gateway');
  });

  test('an endpoint outside the whitelist is refused', () => {
    const { plugin } = setup('notifier-resend', { http: { responses: [{ status: 200, body: '{}' }] } });
    expect(() =>
      plugin.notify(EVENT, { apiKey: 'k', from: 'a@example.com', to: 'b@example.com', endpoint: 'https://api.example.com/emails' })
    ).toThrow(/outside the plugin network permissions/);
  });

  test('a non-2xx response throws', () => {
    const { plugin } = setup('notifier-resend', {
      http: { responses: [{ status: 422, body: '{"message":"from domain not verified"}' }] },
    });
    expect(() => plugin.notify(EVENT, { apiKey: 'k', from: 'a@example.com', to: 'b@example.com' })).toThrow(
      /from domain not verified/
    );
  });
});

describe('notifier-discord', () => {
  const HOOK = 'https://discord.com/api/webhooks/123456789/abcDEF_token-1';

  test('posts a coloured embed to the webhook URL', () => {
    const { host, plugin } = setup('notifier-discord', { http: { responses: [{ status: 204, body: '' }] } });
    const result = plugin.notify(EVENT, { webhookUrl: HOOK });
    expect(result).toEqual({ ok: true });

    const req = request(host);
    expect(req.method).toBe('POST');
    expect(req.url).toBe(HOOK);
    expect(req.headers['Content-Type']).toBe('application/json');

    const body = JSON.parse(req.body);
    expect(body.embeds).toHaveLength(1);
    expect(body.embeds[0].title).toContain('DOWN: API');
    expect(body.embeds[0].description).toContain('https://api.example.com');
    expect(body.embeds[0].description).toContain('bad gateway');
    expect(body.embeds[0].color).toBe(15158332);
    expect(body.username).toBeUndefined();
  });

  test('recovered embeds are green and overrides ride along', () => {
    const { host, plugin } = setup('notifier-discord', { http: { responses: [{ status: 204, body: '' }] } });
    plugin.notify(Object.assign({}, EVENT, { type: 'up' }), {
      webhookUrl: HOOK + '?wait=true',
      username: 'Bangzi Alerts',
      avatarUrl: 'https://example.com/a.png',
    });

    const req = request(host);
    expect(req.url).toBe(HOOK);
    const body = JSON.parse(req.body);
    expect(body.embeds[0].color).toBe(3066993);
    expect(body.username).toBe('Bangzi Alerts');
    expect(body.avatar_url).toBe('https://example.com/a.png');
  });

  test('a Discord error body throws with its message and code', () => {
    const { plugin } = setup('notifier-discord', {
      http: { responses: [{ status: 404, body: '{"message":"Unknown Webhook","code":10015}' }] },
    });
    expect(() => plugin.notify(EVENT, { webhookUrl: HOOK })).toThrow(/Unknown Webhook \(code 10015\) \(HTTP 404\)/);
  });

  test('a non-webhook URL is refused before any call', () => {
    const { host, plugin } = setup('notifier-discord', ok('{}'));
    expect(() => plugin.notify(EVENT, { webhookUrl: 'https://example.com/hook' })).toThrow(/not a Discord webhook URL/);
    expect(host.mock.requests.length).toBe(0);
  });

  test('test() sends a test embed', () => {
    const { host, plugin } = setup('notifier-discord', { http: { responses: [{ status: 204, body: '' }] } });
    const result = plugin.test({ webhookUrl: HOOK });
    expect(result.ok).toBe(true);
    expect(JSON.parse(request(host).body).embeds[0].title).toContain('test notification');
  });

  test('a transport failure never leaks the webhook token', () => {
    const { plugin } = setup('notifier-discord', {
      http: {
        handler: () => {
          throw new Error('Post "https://discord.com/api/webhooks/123456789/abcDEF_token-1": dial tcp: i/o timeout');
        },
      },
    });
    let caught = null;
    try {
      plugin.notify(EVENT, { webhookUrl: HOOK });
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(caught.message).toContain('could not reach discord.com: dial tcp: i/o timeout');
    expect(caught.message).not.toContain('abcDEF_token-1');
  });

  test('a long monitor name is truncated to the embed title limit', () => {
    const { host, plugin } = setup('notifier-discord', { http: { responses: [{ status: 204, body: '' }] } });
    const event = Object.assign({}, EVENT, { monitor: Object.assign({}, EVENT.monitor, { name: 'x'.repeat(300) }) });
    plugin.notify(event, { webhookUrl: HOOK });
    const title = JSON.parse(request(host).body).embeds[0].title;
    expect(title.length).toBeLessThanOrEqual(256);
    expect(title.endsWith('…')).toBe(true);
  });

  test('a long error is truncated to the embed description limit', () => {
    const { host, plugin } = setup('notifier-discord', { http: { responses: [{ status: 204, body: '' }] } });
    const event = Object.assign({}, EVENT, { check: Object.assign({}, EVENT.check, { error: 'e'.repeat(5000) }) });
    plugin.notify(event, { webhookUrl: HOOK });
    const description = JSON.parse(request(host).body).embeds[0].description;
    expect([...description].length).toBeLessThanOrEqual(4096);
    expect(description.endsWith('…')).toBe(true);
  });

  test('a wrapper-less transport failure scrubs the webhook URL', () => {
    const { plugin } = setup('notifier-discord', {
      http: {
        handler: () => {
          throw new Error('dial failed for https://discord.com/api/webhooks/123456789/abcDEF_token-1: i/o timeout');
        },
      },
    });
    let caught = null;
    try {
      plugin.notify(EVENT, { webhookUrl: HOOK });
    } catch (err) {
      caught = err;
    }
    expect(caught.message).toContain('<url>');
    expect(caught.message).not.toContain('abcDEF_token-1');
  });

  test('forbidden usernames are refused before any call', () => {
    const { host, plugin } = setup('notifier-discord', { http: { responses: [{ status: 204, body: '' }] } });
    expect(() => plugin.notify(EVENT, { webhookUrl: HOOK, username: 'Discord Alerts' })).toThrow(/must not contain "discord" or "clyde"/);
    expect(() => plugin.notify(EVENT, { webhookUrl: HOOK, username: 'u'.repeat(81) })).toThrow(/80 characters or fewer/);
    expect(host.mock.requests.length).toBe(0);
  });

  test('field-level errors from Discord are surfaced', () => {
    const { plugin } = setup('notifier-discord', {
      http: {
        responses: [{
          status: 400,
          body: '{"message":"Invalid Form Body","code":50035,"errors":{"embeds.0.color":{"_errors":[{"message":"color value must be an integer"}]}}}',
        }],
      },
    });
    expect(() => plugin.notify(EVENT, { webhookUrl: HOOK })).toThrow(
      /Invalid Form Body: color value must be an integer \(code 50035\) \(HTTP 400\)/
    );
  });

  test('an empty error body still produces a reason', () => {
    const { plugin } = setup('notifier-discord', { http: { responses: [{ status: 500, body: '' }] } });
    expect(() => plugin.notify(EVENT, { webhookUrl: HOOK })).toThrow(/unknown error \(HTTP 500\)/);
  });

  test('the host whitelist is enforced', () => {
    const { plugin } = setup('notifier-discord', { network: ['example.com'], http: { responses: [{ status: 204, body: '' }] } });
    expect(() => plugin.notify(EVENT, { webhookUrl: HOOK })).toThrow(/permissions\.network/);
  });
});

describe('notifier-slack', () => {
  const HOOK = 'https://hooks.slack.com/services/T000/B000/xxxxSECRET';

  test('posts blocks with a text fallback to the webhook URL', () => {
    const { host, plugin } = setup('notifier-slack', ok('ok'));
    const result = plugin.notify(EVENT, { webhookUrl: HOOK });
    expect(result).toEqual({ ok: true });

    const req = request(host);
    expect(req.url).toBe(HOOK);
    const body = JSON.parse(req.body);
    expect(body.text).toContain('DOWN: API is unreachable');
    expect(body.text).toContain('bad gateway');
    expect(body.blocks[0].type).toBe('header');
    expect(body.blocks[0].text.text).toContain('DOWN: API');
    expect(body.blocks[1].text.type).toBe('mrkdwn');
    expect(body.channel).toBeUndefined();
  });

  test('a configured channel rides along for legacy webhooks', () => {
    const { host, plugin } = setup('notifier-slack', ok('ok'));
    plugin.notify(EVENT, { webhookUrl: HOOK, channel: '#ops' });
    expect(JSON.parse(request(host).body).channel).toBe('#ops');
  });

  test('a 200 whose body is not ok is a failure', () => {
    const { plugin } = setup('notifier-slack', ok('channel_not_found'));
    expect(() => plugin.notify(EVENT, { webhookUrl: HOOK })).toThrow(/channel_not_found \(HTTP 200\)/);
  });

  test('a non-slack URL is refused before any call', () => {
    const { host, plugin } = setup('notifier-slack', ok('ok'));
    expect(() => plugin.notify(EVENT, { webhookUrl: 'https://example.com/services/a/b' })).toThrow(
      /not a Slack incoming webhook URL/
    );
    expect(host.mock.requests.length).toBe(0);
  });

  test('test() sends a test message', () => {
    const { host, plugin } = setup('notifier-slack', ok('ok'));
    const result = plugin.test({ webhookUrl: HOOK });
    expect(result.ok).toBe(true);
    expect(JSON.parse(request(host).body).text).toContain('test notification');
  });

  test('a transport failure never leaks the webhook secret', () => {
    const { plugin } = setup('notifier-slack', {
      http: {
        handler: () => {
          throw new Error('Post "https://hooks.slack.com/services/T000/B000/xxxxSECRET": dial tcp: i/o timeout');
        },
      },
    });
    let caught = null;
    try {
      plugin.notify(EVENT, { webhookUrl: HOOK });
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(caught.message).toContain('could not reach hooks.slack.com: dial tcp: i/o timeout');
    expect(caught.message).not.toContain('xxxxSECRET');
  });

  test('header and section blocks respect Slack length limits', () => {
    const { host, plugin } = setup('notifier-slack', ok('ok'));
    const event = Object.assign({}, EVENT, {
      monitor: Object.assign({}, EVENT.monitor, { name: 'y'.repeat(200) }),
      check: Object.assign({}, EVENT.check, { error: 'e'.repeat(4000) }),
    });
    plugin.notify(event, { webhookUrl: HOOK });
    const body = JSON.parse(request(host).body);
    expect([...body.blocks[0].text.text].length).toBeLessThanOrEqual(150);
    expect([...body.blocks[1].text.text].length).toBeLessThanOrEqual(3000);
    expect(body.blocks[1].text.text.endsWith('…')).toBe(true);
  });

  test('the section omits the title and escapes mrkdwn, the fallback stays raw', () => {
    const { host, plugin } = setup('notifier-slack', ok('ok'));
    const event = Object.assign({}, EVENT, {
      check: Object.assign({}, EVENT.check, { error: 'bad <gateway> & *broken*' }),
    });
    plugin.notify(event, { webhookUrl: HOOK });
    const body = JSON.parse(request(host).body);
    expect(body.blocks[1].text.text).not.toContain('DOWN: API is unreachable');
    expect(body.blocks[1].text.text).toContain('bad &lt;gateway&gt; &amp; *broken*');
    expect(body.text).toContain('DOWN: API is unreachable');
    expect(body.text).toContain('bad <gateway> & *broken*');
  });

  test('a wrapper-less transport failure scrubs the webhook URL', () => {
    const { plugin } = setup('notifier-slack', {
      http: {
        handler: () => {
          throw new Error('dial failed for https://hooks.slack.com/services/T000/B000/xxxxSECRET: i/o timeout');
        },
      },
    });
    let caught = null;
    try {
      plugin.notify(EVENT, { webhookUrl: HOOK });
    } catch (err) {
      caught = err;
    }
    expect(caught.message).toContain('<url>');
    expect(caught.message).not.toContain('xxxxSECRET');
  });

  test('an empty error body still produces a reason', () => {
    const { plugin } = setup('notifier-slack', { http: { responses: [{ status: 500, body: '' }] } });
    expect(() => plugin.notify(EVENT, { webhookUrl: HOOK })).toThrow(/unknown error \(HTTP 500\)/);
  });

  test('the host whitelist is enforced', () => {
    const { plugin } = setup('notifier-slack', { network: ['example.com'], http: { responses: [{ status: 200, body: 'ok' }] } });
    expect(() => plugin.notify(EVENT, { webhookUrl: HOOK })).toThrow(/permissions\.network/);
  });
});

describe('notifier-pagerduty', () => {
  const ACCEPTED = { http: { responses: [{ status: 202, body: '{"status":"success","message":"Event processed"}' }] } };

  test('a down alert triggers an incident with custom details', () => {
    const { host, plugin } = setup('notifier-pagerduty', ACCEPTED);
    const result = plugin.notify(EVENT, { integrationKey: 'KEY123' });
    expect(result).toEqual({ ok: true });

    const req = request(host);
    expect(req.url).toBe('https://events.pagerduty.com/v2/enqueue');
    const body = JSON.parse(req.body);
    expect(body.routing_key).toBe('KEY123');
    expect(body.event_action).toBe('trigger');
    expect(body.dedup_key).toBe('bangzi:m-m1');
    expect(body.payload.summary).toContain('DOWN: API');
    expect(body.payload.severity).toBe('critical');
    expect(body.payload.custom_details.url).toBe('https://api.example.com');
    expect(body.payload.custom_details.statusCode).toBe(502);
    expect(body.payload.custom_details.error).toBe('bad gateway');
  });

  test('a recovered alert resolves the same dedup key', () => {
    const { host, plugin } = setup('notifier-pagerduty', ACCEPTED);
    plugin.notify(Object.assign({}, EVENT, { type: 'up' }), { integrationKey: 'KEY123', severity: 'error' });
    const body = JSON.parse(request(host).body);
    expect(body.event_action).toBe('resolve');
    expect(body.dedup_key).toBe('bangzi:m-m1');
    expect(body.payload).toBeUndefined();
  });

  test('the configured severity rides on the trigger', () => {
    const { host, plugin } = setup('notifier-pagerduty', ACCEPTED);
    plugin.notify(EVENT, { integrationKey: 'KEY123', severity: 'warning' });
    expect(JSON.parse(request(host).body).payload.severity).toBe('warning');
  });

  test('a PagerDuty rejection throws with its errors', () => {
    const { plugin } = setup('notifier-pagerduty', {
      http: { responses: [{ status: 400, body: '{"status":"invalid event","errors":["Event object is malformed on payload.summary"]}' }] },
    });
    expect(() => plugin.notify(EVENT, { integrationKey: 'KEY123' })).toThrow(/payload\.summary/);
  });

  test('a plain-text rejection (malformed routing key) is quoted, not "unexpected"', () => {
    const { plugin } = setup('notifier-pagerduty', {
      http: { responses: [{ status: 400, body: 'Invalid routing key' }] },
    });
    expect(() => plugin.notify(EVENT, { integrationKey: 'KEY123' })).toThrow(/notifier-pagerduty: Invalid routing key \(HTTP 400\)/);
  });

  test('test() sends a change event to the change endpoint, not an incident', () => {
    const { host, plugin } = setup('notifier-pagerduty', ACCEPTED);
    const result = plugin.test({ integrationKey: 'KEY123' });
    expect(result.ok).toBe(true);
    const req = request(host);
    // Change events are a separate endpoint and take no event_action/dedup_key.
    expect(req.url).toBe('https://events.pagerduty.com/v2/change/enqueue');
    const body = JSON.parse(req.body);
    expect(body.event_action).toBeUndefined();
    expect(body.dedup_key).toBeUndefined();
    expect(body.payload.summary).toContain('test notification');
  });

  test('an unknown severity is refused before any call', () => {
    const { host, plugin } = setup('notifier-pagerduty', ACCEPTED);
    expect(() => plugin.notify(EVENT, { integrationKey: 'KEY123', severity: 'bogus-high' })).toThrow(/severity "bogus-high"/);
    expect(host.mock.requests.length).toBe(0);
  });

  test('a long monitor name is truncated to the 1024-character summary cap', () => {
    const { host, plugin } = setup('notifier-pagerduty', ACCEPTED);
    const event = Object.assign({}, EVENT, { monitor: Object.assign({}, EVENT.monitor, { name: 'z'.repeat(2000) }) });
    plugin.notify(event, { integrationKey: 'KEY123' });
    const summary = JSON.parse(request(host).body).payload.summary;
    expect([...summary].length).toBeLessThanOrEqual(1024);
    expect(summary.endsWith('…')).toBe(true);
  });

  test('a wrapper-less transport failure scrubs the URL', () => {
    const { plugin } = setup('notifier-pagerduty', {
      http: {
        handler: () => {
          throw new Error('dial failed for https://events.pagerduty.com/v2/enqueue: i/o timeout');
        },
      },
    });
    let caught = null;
    try {
      plugin.notify(EVENT, { integrationKey: 'KEY123' });
    } catch (err) {
      caught = err;
    }
    expect(caught.message).toContain('<url>');
    expect(caught.message).not.toContain('https://');
  });

  test('the host whitelist is enforced', () => {
    const { plugin } = setup('notifier-pagerduty', { network: ['example.com'], http: { responses: [ACCEPTED.http.responses[0]] } });
    expect(() => plugin.notify(EVENT, { integrationKey: 'KEY123' })).toThrow(/permissions\.network/);
  });

  test('without a monitor id the dedup key falls back to name and URL, stably', () => {
    const { host, plugin } = setup('notifier-pagerduty', {
      http: { responses: [ACCEPTED.http.responses[0], ACCEPTED.http.responses[0]] },
    });
    const bare = { name: 'API', url: 'https://api.example.com', kind: 'http' };
    plugin.notify(Object.assign({}, EVENT, { monitor: bare }), { integrationKey: 'KEY123' });
    plugin.notify(Object.assign({}, EVENT, { type: 'up', monitor: bare }), { integrationKey: 'KEY123' });
    const bodies = host.mock.requests.map((r) => JSON.parse(r.body));
    expect(bodies[0].dedup_key).toBe('bangzi:API:https:--api.example.com');
    expect(bodies[1].dedup_key).toBe(bodies[0].dedup_key);
    expect(bodies[1].event_action).toBe('resolve');
  });
});

describe('notifier-aliyun-sms', () => {
  const CONFIG = {
    accessKeyId: 'LTAI123',
    accessKeySecret: 'secretvalue',
    signName: 'Bangzi监控',
    templateCode: 'SMS_123456789',
    phoneNumbers: '13800000000, 13900000000',
  };
  const enc = (s) => encodeURIComponent(s).replace(/!/g, '%21').replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\*/g, '%2A');

  test('signs the request the way Aliyun verifies it', () => {
    const { host, plugin } = setup('notifier-aliyun-sms', ok('{"Code":"OK","Message":"OK","RequestId":"r1"}'));
    const result = plugin.notify(EVENT, CONFIG);
    expect(result).toEqual({ ok: true });

    const req = request(host);
    expect(req.method).toBe('POST');
    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe('https://dysmsapi.aliyuncs.com/');
    const params = Object.fromEntries(url.searchParams.entries());
    expect(params.Action).toBe('SendSms');
    expect(params.PhoneNumbers).toBe('13800000000,13900000000');
    expect(params.SignName).toBe('Bangzi监控');
    expect(params.TemplateCode).toBe('SMS_123456789');
    expect(params.Timestamp).toBe('2023-11-14T22:13:20Z');
    expect(params.SignatureNonce).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(params.TemplateParam)).toEqual({ name: 'API', status: '故障', url: 'https://api.example.com' });

    const signed = Object.keys(params).filter((k) => k !== 'Signature').sort();
    const canonical = signed.map((k) => enc(k) + '=' + enc(params[k])).join('&');
    const expected = nodeCrypto.createHmac('sha1', 'secretvalue&').update('POST&%2F&' + enc(canonical)).digest('base64');
    expect(params.Signature).toBe(expected);
  });

  test('recovered alerts use the recovery status word', () => {
    const { host, plugin } = setup('notifier-aliyun-sms', ok('{"Code":"OK"}'));
    plugin.notify(Object.assign({}, EVENT, { type: 'up' }), CONFIG);
    const params = Object.fromEntries(new URL(request(host).url).searchParams.entries());
    expect(JSON.parse(params.TemplateParam).status).toBe('恢复');
  });

  test('a non-OK Code throws with Aliyun message', () => {
    const { plugin } = setup('notifier-aliyun-sms', ok('{"Code":"isv.BUSINESS_LIMIT_CONTROL","Message":"Business limit control"}'));
    expect(() => plugin.notify(EVENT, CONFIG)).toThrow(/Business limit control \(Code isv\.BUSINESS_LIMIT_CONTROL\)/);
  });

  test('missing recipients throw before any call', () => {
    const { host, plugin } = setup('notifier-aliyun-sms', ok('{"Code":"OK"}'));
    expect(() => plugin.notify(EVENT, Object.assign({}, CONFIG, { phoneNumbers: ' , ' }))).toThrow(/at least one phone number/);
    expect(host.mock.requests.length).toBe(0);
  });

  test('a bracketed sign name and spaced phone numbers are normalized', () => {
    const { host, plugin } = setup('notifier-aliyun-sms', ok('{"Code":"OK"}'));
    plugin.notify(EVENT, Object.assign({}, CONFIG, { signName: '【Bangzi监控】', phoneNumbers: '138 0000-0000' }));
    const params = Object.fromEntries(new URL(request(host).url).searchParams.entries());
    expect(params.SignName).toBe('Bangzi监控');
    expect(params.PhoneNumbers).toBe('13800000000');
  });

  test('a secret longer than the HMAC block is hashed first', () => {
    const { host, plugin } = setup('notifier-aliyun-sms', ok('{"Code":"OK"}'));
    const secret = 's'.repeat(100);
    plugin.notify(EVENT, Object.assign({}, CONFIG, { accessKeySecret: secret }));
    const params = Object.fromEntries(new URL(request(host).url).searchParams.entries());
    const signed = Object.keys(params).filter((k) => k !== 'Signature').sort();
    const canonical = signed.map((k) => enc(k) + '=' + enc(params[k])).join('&');
    const expected = nodeCrypto.createHmac('sha1', secret + '&').update('POST&%2F&' + enc(canonical)).digest('base64');
    expect(params.Signature).toBe(expected);
  });

  test('test() sends the test status word', () => {
    const { host, plugin } = setup('notifier-aliyun-sms', ok('{"Code":"OK"}'));
    const result = plugin.test(CONFIG);
    expect(result.ok).toBe(true);
    const params = Object.fromEntries(new URL(request(host).url).searchParams.entries());
    expect(JSON.parse(params.TemplateParam).status).toBe('测试');
  });

  test('a wrapper-less transport failure scrubs the signed URL', () => {
    const { plugin } = setup('notifier-aliyun-sms', {
      http: {
        handler: () => {
          throw new Error('dial failed for https://dysmsapi.aliyuncs.com/?Signature=abcREPLAY&SignatureNonce=xyz: i/o timeout');
        },
      },
    });
    let caught = null;
    try {
      plugin.notify(EVENT, CONFIG);
    } catch (err) {
      caught = err;
    }
    expect(caught.message).toContain('<url>');
    expect(caught.message).not.toContain('Signature=');
    expect(caught.message).not.toContain('abcREPLAY');
  });

  test('the host whitelist is enforced', () => {
    const { plugin } = setup('notifier-aliyun-sms', { network: ['example.com'], http: { responses: [{ status: 200, body: '{"Code":"OK"}' }] } });
    expect(() => plugin.notify(EVENT, CONFIG)).toThrow(/permissions\.network/);
  });

  test('signing survives non-ASCII sign names, monitor names and URL punctuation', () => {
    const { host, plugin } = setup('notifier-aliyun-sms', ok('{"Code":"OK"}'));
    const event = Object.assign({}, EVENT, {
      monitor: { id: 'm1', name: 'API 服务 🚀', url: 'https://api.example.com/health?a=1&b=two words', kind: 'http' },
    });
    plugin.notify(event, Object.assign({}, CONFIG, { signName: 'Bangzi监控报警' }));

    const params = Object.fromEntries(new URL(request(host).url).searchParams.entries());
    expect(JSON.parse(params.TemplateParam).name).toBe('API 服务 🚀');
    const signed = Object.keys(params).filter((k) => k !== 'Signature').sort();
    const canonical = signed.map((k) => enc(k) + '=' + enc(params[k])).join('&');
    const expected = nodeCrypto.createHmac('sha1', 'secretvalue&').update('POST&%2F&' + enc(canonical)).digest('base64');
    expect(params.Signature).toBe(expected);
  });
});

describe('notifier-ntfy', () => {
  const ACCEPTED = { http: { responses: [{ status: 200, body: '{"id":"abc","event":"message","topic":"bangzi-alerts"}' }] } };

  test('a down alert publishes at maximum priority with a click URL', () => {
    const { host, plugin } = setup('notifier-ntfy', ACCEPTED);
    const result = plugin.notify(EVENT, { topic: 'bangzi-alerts' });
    expect(result).toEqual({ ok: true });

    const req = request(host);
    expect(req.url).toBe('https://ntfy.sh/');
    const body = JSON.parse(req.body);
    expect(body.topic).toBe('bangzi-alerts');
    expect(body.title).toContain('DOWN: API');
    expect(body.message).toContain('bad gateway');
    expect(body.priority).toBe(5);
    expect(body.tags).toEqual(['warning']);
    expect(body.click).toBe('https://api.example.com');
    expect(req.headers.Authorization).toBeUndefined();
  });

  test('recovery publishes quieter and a token rides as a bearer header', () => {
    const { host, plugin } = setup('notifier-ntfy', ACCEPTED);
    plugin.notify(Object.assign({}, EVENT, { type: 'up' }), { topic: 'bangzi-alerts', accessToken: 'tk_secret' });
    const req = request(host);
    expect(req.headers.Authorization).toBe('Bearer tk_secret');
    const body = JSON.parse(req.body);
    expect(body.priority).toBe(3);
    expect(body.tags).toEqual(['heavy_check_mark']);
  });

  test('an error-shaped response throws', () => {
    const { plugin } = setup('notifier-ntfy', { http: { responses: [{ status: 400, body: '{"code":40001,"error":"topic is invalid"}' }] } });
    expect(() => plugin.notify(EVENT, { topic: 'bangzi-alerts' })).toThrow(/topic is invalid \(HTTP 400\)/);
  });

  test('test() publishes a test message', () => {
    const { host, plugin } = setup('notifier-ntfy', ACCEPTED);
    const result = plugin.test({ topic: 'bangzi-alerts' });
    expect(result.ok).toBe(true);
    expect(JSON.parse(request(host).body).title).toContain('test notification');
  });

  test('a 200 that is not a published message throws', () => {
    const { plugin } = setup('notifier-ntfy', { http: { responses: [{ status: 200, body: '{"event":"keepalive"}' }] } });
    expect(() => plugin.notify(EVENT, { topic: 'bangzi-alerts' })).toThrow(/unknown error \(HTTP 200\)/);
  });

  test('an invalid topic is refused before any call', () => {
    const { host, plugin } = setup('notifier-ntfy', ACCEPTED);
    expect(() => plugin.notify(EVENT, { topic: 'bad topic!' })).toThrow(/topic must be 1-64/);
    expect(() => plugin.notify(EVENT, { topic: 'a'.repeat(65) })).toThrow(/topic must be 1-64/);
    expect(host.mock.requests.length).toBe(0);
  });

  test('a long CJK monitor name stays inside the 1024-byte title limit', () => {
    const { host, plugin } = setup('notifier-ntfy', ACCEPTED);
    const event = Object.assign({}, EVENT, { monitor: Object.assign({}, EVENT.monitor, { name: '监'.repeat(400) }) });
    plugin.notify(event, { topic: 'bangzi-alerts' });
    const body = JSON.parse(request(host).body);
    expect(Buffer.byteLength(body.title, 'utf8')).toBeLessThanOrEqual(1024);
    expect(Buffer.byteLength(body.message, 'utf8')).toBeLessThanOrEqual(4096);
  });

  test('a wrapper-less transport failure scrubs the URL', () => {
    const { plugin } = setup('notifier-ntfy', {
      http: {
        handler: () => {
          throw new Error('dial failed for https://ntfy.sh/: i/o timeout');
        },
      },
    });
    let caught = null;
    try {
      plugin.notify(EVENT, { topic: 'bangzi-alerts' });
    } catch (err) {
      caught = err;
    }
    expect(caught.message).toContain('<url>');
    expect(caught.message).not.toContain('https://');
  });

  test('the host whitelist is enforced', () => {
    const { plugin } = setup('notifier-ntfy', { network: ['example.com'], http: { responses: [ACCEPTED.http.responses[0]] } });
    expect(() => plugin.notify(EVENT, { topic: 'bangzi-alerts' })).toThrow(/permissions\.network/);
  });
});

describe('notifier-pushover', () => {
  const ACCEPTED = { http: { responses: [{ status: 200, body: '{"status":1,"request":"req123"}' }] } };
  const CONFIG = { apiToken: 'appTOKEN', userKey: 'userKEY' };

  test('a down alert posts a form body at high priority', () => {
    const { host, plugin } = setup('notifier-pushover', ACCEPTED);
    const result = plugin.notify(EVENT, CONFIG);
    expect(result).toEqual({ ok: true });

    const req = request(host);
    expect(req.url).toBe('https://api.pushover.net/1/messages.json');
    expect(req.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const form = Object.fromEntries(new URLSearchParams(req.body).entries());
    expect(form.token).toBe('appTOKEN');
    expect(form.user).toBe('userKEY');
    expect(form.title).toContain('DOWN: API');
    expect(form.message).toContain('bad gateway');
    expect(form.priority).toBe('1');
    expect(form.device).toBeUndefined();
  });

  test('recovery is normal priority and a device narrows delivery', () => {
    const { host, plugin } = setup('notifier-pushover', ACCEPTED);
    plugin.notify(Object.assign({}, EVENT, { type: 'up' }), Object.assign({}, CONFIG, { device: 'iphone15' }));
    const form = Object.fromEntries(new URLSearchParams(request(host).body).entries());
    expect(form.priority).toBe('0');
    expect(form.device).toBe('iphone15');
  });

  test('a Pushover rejection throws with its errors', () => {
    const { plugin } = setup('notifier-pushover', {
      http: { responses: [{ status: 400, body: '{"errors":["application token is invalid"],"status":0}' }] },
    });
    expect(() => plugin.notify(EVENT, CONFIG)).toThrow(/application token is invalid \(HTTP 400\)/);
  });

  test('test() sends a test message', () => {
    const { host, plugin } = setup('notifier-pushover', ACCEPTED);
    const result = plugin.test(CONFIG);
    expect(result.ok).toBe(true);
    const form = Object.fromEntries(new URLSearchParams(request(host).body).entries());
    expect(form.title).toContain('test notification');
    expect(form.priority).toBe('0');
  });

  test('long titles and messages are truncated to Pushover limits', () => {
    const { host, plugin } = setup('notifier-pushover', ACCEPTED);
    const event = Object.assign({}, EVENT, {
      monitor: Object.assign({}, EVENT.monitor, { name: 'n'.repeat(300) }),
      check: Object.assign({}, EVENT.check, { error: 'e'.repeat(2000) }),
    });
    plugin.notify(event, CONFIG);
    const form = Object.fromEntries(new URLSearchParams(request(host).body).entries());
    expect([...form.title].length).toBeLessThanOrEqual(250);
    expect(form.title.endsWith('…')).toBe(true);
    expect([...form.message].length).toBeLessThanOrEqual(1024);
    expect(form.message.endsWith('…')).toBe(true);
  });

  test('a wrapper-less transport failure scrubs the URL', () => {
    const { plugin } = setup('notifier-pushover', {
      http: {
        handler: () => {
          throw new Error('dial failed for https://api.pushover.net/1/messages.json: i/o timeout');
        },
      },
    });
    let caught = null;
    try {
      plugin.notify(EVENT, CONFIG);
    } catch (err) {
      caught = err;
    }
    expect(caught.message).toContain('<url>');
    expect(caught.message).not.toContain('https://');
  });

  test('the host whitelist is enforced', () => {
    const { plugin } = setup('notifier-pushover', { network: ['example.com'], http: { responses: [ACCEPTED.http.responses[0]] } });
    expect(() => plugin.notify(EVENT, CONFIG)).toThrow(/permissions\.network/);
  });
});
