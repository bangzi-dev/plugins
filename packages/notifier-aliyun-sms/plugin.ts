// Alibaba Cloud SMS notifier (SendSms RPC API).
//
// Aliyun signs every RPC request: the parameters are sorted, RFC 3986
// percent-encoded, prefixed with "POST&%2F&" and HMAC-SHA1-signed with
// "<accessKeySecret>&" as the key. The host offers SHA-1 and HMAC-SHA256
// but no HMAC-SHA1, so the HMAC construction is assembled by hand from
// `host.crypto.sha1` below — the standard ipad/opad construction over
// byte strings. The percent-encoding is also built by hand: a
// QueryEscape-style space ("+") would change the signed string.

const ENDPOINT = 'https://dysmsapi.aliyuncs.com/';

// Mirrors manifest.configSchema, which the host validates before a call reaches here.
interface AliyunSmsConfig {
  accessKeyId: string;
  accessKeySecret: string;
  signName: string;
  templateCode: string;
  phoneNumbers: string[];
  region: string;
}

interface AliyunSmsResponse {
  Code?: string;
  Message?: string;
  RequestId?: string;
}

function readConfig(config: Record<string, unknown>): AliyunSmsConfig {
  if (!config || typeof config.accessKeyId !== 'string' || !config.accessKeyId.trim()) {
    throw new Error('notifier-aliyun-sms: accessKeyId is required');
  }
  if (typeof config.accessKeySecret !== 'string' || !config.accessKeySecret) {
    throw new Error('notifier-aliyun-sms: accessKeySecret is required');
  }
  if (typeof config.signName !== 'string' || !config.signName.trim()) {
    throw new Error('notifier-aliyun-sms: signName is required');
  }
  if (typeof config.templateCode !== 'string' || !config.templateCode.trim()) {
    throw new Error('notifier-aliyun-sms: templateCode is required');
  }
  // The console shows sign names wrapped in 【】, but the API wants the bare
  // name; strip one surrounding pair (or ASCII [...]) so copy-pasting the
  // bracketed form does not fail with isv.SMS_SIGNATURE_ILLEGAL.
  let signName = config.signName.trim();
  if (
    (signName.startsWith('【') && signName.endsWith('】')) ||
    (signName.startsWith('[') && signName.endsWith(']'))
  ) {
    signName = signName.slice(1, -1).trim();
  }
  if (!signName) throw new Error('notifier-aliyun-sms: signName is required');
  const phoneNumbers = (typeof config.phoneNumbers === 'string' ? config.phoneNumbers.split(',') : [])
    .map((p) => p.replace(/[\s-]/g, ''))
    .filter((p) => p !== '');
  if (phoneNumbers.length === 0) throw new Error('notifier-aliyun-sms: at least one phone number is required');
  for (const phone of phoneNumbers) {
    if (!/^\+?\d+$/.test(phone)) throw new Error('notifier-aliyun-sms: phone number "' + phone + '" is not a phone number');
  }
  const region = typeof config.region === 'string' && config.region ? config.region : 'cn-hangzhou';
  if (!/^[a-z0-9-]+$/.test(region)) throw new Error('notifier-aliyun-sms: region "' + region + '" is not a region id');
  return {
    accessKeyId: config.accessKeyId.trim(),
    accessKeySecret: config.accessKeySecret,
    signName: signName,
    templateCode: config.templateCode.trim(),
    phoneNumbers: phoneNumbers,
    region: region,
  };
}

// UTF-8 encoding as a byte string (one byte per code unit), the same
// representation the host's hash helpers consume.
function utf8Bytes(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) {
      out += String.fromCharCode(cp);
    } else if (cp < 0x800) {
      out += String.fromCharCode(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out += String.fromCharCode(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out += String.fromCharCode(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return out;
}

function hexToBytes(hex: string): string {
  let out = '';
  for (let i = 0; i + 1 < hex.length; i += 2) {
    out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  }
  return out;
}

// HMAC-SHA1 over byte strings, returned base64: keys longer than the
// 64-byte block are hashed first, shorter ones zero-padded, per RFC 2104.
function hmacSha1Base64(key: string, message: string): string {
  let k = key;
  if (k.length > 64) k = hexToBytes(host.crypto.sha1(k, 'hex'));
  while (k.length < 64) k += '\0';
  let ipad = '';
  let opad = '';
  for (let i = 0; i < 64; i++) {
    const b = k.charCodeAt(i);
    ipad += String.fromCharCode(b ^ 0x36);
    opad += String.fromCharCode(b ^ 0x5c);
  }
  const inner = hexToBytes(host.crypto.sha1(ipad + message, 'hex'));
  return host.crypto.base64encode(hexToBytes(host.crypto.sha1(opad + inner, 'hex')));
}

// RFC 3986 percent-encoding: unreserved bytes pass through, every other
// UTF-8 byte becomes %XX with uppercase hex.
function percentEncode(s: string): string {
  const bytes = utf8Bytes(s);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes.charCodeAt(i);
    const unreserved =
      (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) ||
      b === 0x2d || b === 0x5f || b === 0x2e || b === 0x7e;
    out += unreserved
      ? String.fromCharCode(b)
      : '%' + (b < 16 ? '0' : '') + b.toString(16).toUpperCase();
  }
  return out;
}

function buildParams(event: BangziEvent, config: AliyunSmsConfig): Record<string, string> {
  const monitor: BangziMonitor = event.monitor || {};
  const status = event.type === 'down' ? '故障' : event.type === 'test' ? '测试' : '恢复';
  const templateParam = JSON.stringify({
    name: monitor.name || '监控',
    status: status,
    url: monitor.url || '',
  });
  // Aliyun timestamps are UTC seconds without a fractional part.
  const timestamp = new Date(host.util.now()).toISOString().slice(0, 19) + 'Z';
  return {
    AccessKeyId: config.accessKeyId,
    Action: 'SendSms',
    Format: 'JSON',
    PhoneNumbers: config.phoneNumbers.join(','),
    RegionId: config.region,
    SignName: config.signName,
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: host.crypto.randomBytes(16, 'hex'),
    SignatureVersion: '1.0',
    TemplateCode: config.templateCode,
    TemplateParam: templateParam,
    Timestamp: timestamp,
    Version: '2017-05-25',
  };
}

function sign(params: Record<string, string>, secret: string): string {
  const keys = Object.keys(params).sort();
  const canonical = keys.map((k) => percentEncode(k) + '=' + percentEncode(params[k])).join('&');
  const stringToSign = 'POST&%2F&' + percentEncode(canonical);
  return hmacSha1Base64(utf8Bytes(secret + '&'), utf8Bytes(stringToSign));
}

// A failed host call arrives as a GoError with the worker's own frames.
// The signed URL carries a nonce and a signature but not the secret; still,
// only the reason is kept, never the URL.
function hostErrorReason(cause: unknown): string {
  const failure = (cause || {}) as { message?: unknown };
  const message = String(failure.message || cause).split('\n')[0];
  const at = message.indexOf('": ');
  if (at >= 0) return message.slice(at + 3);
  // No Go wrapper to strip: scrub any URL rather than echo one back,
  // since a URL here can carry a credential or a replayable signature.
  return message.replace(/https?:\/\/\S+/g, '<url>');
}

function send(event: BangziEvent, config: AliyunSmsConfig): { ok: boolean } {
  const params = buildParams(event, config);
  params.Signature = sign(params, config.accessKeySecret);
  const query = Object.keys(params)
    .sort()
    .map((k) => percentEncode(k) + '=' + percentEncode(params[k]))
    .join('&');

  let response: HostHttpResponse;
  try {
    response = host.http.post(ENDPOINT + '?' + query, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeoutMs: 8000,
    });
  } catch (cause) {
    throw new Error('notifier-aliyun-sms: could not reach ' + ENDPOINT.split('/')[2] + ': ' + hostErrorReason(cause));
  }

  let result: AliyunSmsResponse;
  try {
    result = JSON.parse(response.body);
  } catch (err) {
    throw new Error('notifier-aliyun-sms: unexpected response (HTTP ' + response.status + '): ' + response.body);
  }
  if (result.Code !== 'OK') {
    throw new Error('notifier-aliyun-sms: ' + (result.Message || 'unknown error') + ' (Code ' + (result.Code || response.status) + ')');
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
    return { ok: true, message: 'Aliyun SMS test message sent' };
  },
};

export = plugin;
