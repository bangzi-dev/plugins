'use strict';

// Node/Bun-compatible mock of the Bangzi plugin host API.
//
// The real runtime is goja, not Node: a plugin runs in a sandbox with no event
// loop, no module loader and no Node built-ins. This mock exists so plugin
// logic can be unit-tested in Node before it is loaded into the host; it is not
// a second runtime and it does not add capabilities the host does not have.
// Everything the mock does beyond the documented contract (recording requests,
// scripted responses, fake TCP servers) is test scaffolding.
//
// The crypto helpers use byte-string semantics: one UTF-16 code unit per byte,
// which is what protocol code needs in order to hash or sign arbitrary binary
// data. A code unit above 255 has no byte to stand for, so the host refuses the
// input rather than hashing something else; the mock refuses it too, otherwise a
// plugin would pass here and fail on load.

const nodeCrypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Mirror of the host's cap on one crypto.randomBytes call. */
const MAX_RANDOM_BYTES = 1024;

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (Array.isArray(value)) return Buffer.from(value);
  throw new Error('mock host: expected bytes (Buffer, Uint8Array or number[])');
}

function byteString(value) {
  const s = String(value);
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0xff) {
      throw new Error('mock host: input is not a byte string: code unit U+' +
        s.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0') + ' is above 255');
    }
  }
  return Buffer.from(s, 'latin1');
}

function digestToString(buf, encoding) {
  const enc = encoding === undefined || encoding === null || encoding === '' ? 'base64' : String(encoding).toLowerCase();
  if (enc !== 'base64' && enc !== 'hex') {
    throw new Error('mock host: unsupported encoding "' + encoding + '"');
  }
  return buf.toString(enc);
}

// The host names the digest the caller's protocol checks instead of picking the
// strongest one, and refuses anything else; the mock has to agree or a plugin
// written against an unsupported hash passes here and fails on load.
function oaepHashName(hash) {
  const name = String(hash === undefined || hash === null ? '' : hash).trim().toLowerCase();
  if (name === '' || name === 'sha256') return 'sha256';
  if (name === 'sha1') return 'sha1';
  throw new Error('mock host: unsupported rsa oaep hash "' + hash + '", expected "sha1" or "sha256"');
}

function hostnameOf(url) {
  const match = /^https?:\/\/([^/?#:]+|\[[^\]]+\])/i.exec(String(url));
  return match ? match[1].toLowerCase() : '';
}

/** Matches a hostname against one manifest whitelist entry (exact or `*.domain`). */
function hostAllowed(patterns, hostname) {
  for (const raw of patterns) {
    const pattern = String(raw).toLowerCase();
    if (pattern === hostname) return true;
    if (pattern.charAt(0) === '*' && pattern.charAt(1) === '.') {
      const suffix = pattern.slice(1);
      if (hostname.length > suffix.length && hostname.endsWith(suffix)) return true;
    }
  }
  return false;
}

// The configured endpoint, derived from the net options. Stating
// endpointHost/endpointPort is enough — the legacy `endpoint: true` flag is
// still accepted — so forgetting the flag cannot silently disable the
// restriction the real host enforces.
function deriveEndpoint(netOptions) {
  const o = netOptions || {};
  const host = String(o.endpointHost || '');
  const port = Number(o.endpointPort || 0);
  if (!o.endpoint && !host && !port) return null;
  return { host, port };
}

function normalizeMockHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '');
}

function sameMockHost(a, b) {
  return normalizeMockHost(a) === normalizeMockHost(b);
}

function createHttp(options, records, endpoint) {
  const responses = Array.isArray(options.responses) ? options.responses.slice() : [];
  const handler = typeof options.handler === 'function' ? options.handler : null;
  const fallback = options.fallback || { status: 200, body: '{}', headers: {} };
  const network = Array.isArray(options.network) ? options.network : null;

  function call(method, url, opts) {
    const o = opts || {};
    const request = {
      method,
      url: String(url),
      headers: o.headers || {},
      body: o.body === undefined ? null : o.body,
      timeoutMs: o.timeoutMs === undefined ? null : o.timeoutMs,
    };
    records.push(request);

    // Like the real host, an endpoint-scoped plugin has no HTTP at all —
    // the mock must not offer a capability the host refuses.
    if (endpoint) throw new Error('host.http: HTTP is unavailable to endpoint-scoped plugins');

    const hostname = hostnameOf(request.url);
    if (!hostname) throw new Error('host.http: not an absolute http(s) URL: ' + request.url);
    if (network && !hostAllowed(network, hostname)) {
      throw new Error('host.http: host "' + hostname + '" is not in permissions.network');
    }

    let response = handler ? handler(request) : responses.length ? responses.shift() : fallback;
    if (typeof response === 'function') response = response(request);
    if (!response || typeof response !== 'object') {
      throw new Error('mock host: a scripted HTTP response must be an object');
    }
    return {
      status: response.status === undefined ? 200 : response.status,
      body: response.body === undefined ? '' : String(response.body),
      headers: response.headers || {},
    };
  }

  return {
    get(url, opts) {
      return call('GET', url, opts);
    },
    post(url, opts) {
      return call('POST', url, opts);
    },
  };
}

function createCrypto() {
  return {
    hmacSha256(key, message, encoding) {
      return digestToString(nodeCrypto.createHmac('sha256', byteString(key)).update(byteString(message)).digest(), encoding);
    },
    sha256(message, encoding) {
      return digestToString(nodeCrypto.createHash('sha256').update(byteString(message)).digest(), encoding);
    },
    sha1(message, encoding) {
      return digestToString(nodeCrypto.createHash('sha1').update(byteString(message)).digest(), encoding);
    },
    md5(message, encoding) {
      return digestToString(nodeCrypto.createHash('md5').update(byteString(message)).digest(), encoding);
    },
    randomBytes(n, encoding) {
      const want = Number(n);
      if (!Number.isInteger(want) || want < 1 || want > MAX_RANDOM_BYTES) {
        throw new Error('mock host: random length must be between 1 and ' + MAX_RANDOM_BYTES + ' bytes, got ' + n);
      }
      return digestToString(nodeCrypto.randomBytes(want), encoding);
    },
    rsaEncrypt(publicKey, message, hash, encoding) {
      const oaepHash = oaepHashName(hash);
      let key;
      try {
        key = nodeCrypto.createPublicKey(String(publicKey));
      } catch (err) {
        throw new Error('mock host: parse rsa public key: ' + err.message);
      }
      if (key.asymmetricType !== 'public') {
        throw new Error('mock host: key is not an RSA public key');
      }
      return digestToString(
        nodeCrypto.publicEncrypt(
          { key, padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash },
          byteString(message),
        ),
        encoding,
      );
    },
    base64encode(s) {
      return byteString(s).toString('base64');
    },
    base64decode(s) {
      return Buffer.from(String(s), 'base64').toString('latin1');
    },
    urlEncode(s) {
      return encodeURIComponent(String(s));
    },
  };
}

function createKv(store) {
  return {
    get(key) {
      const raw = store.get(String(key));
      if (raw === undefined) return undefined;
      try {
        return JSON.parse(raw);
      } catch (err) {
        return raw;
      }
    },
    set(key, value) {
      store.set(String(key), JSON.stringify(value === undefined ? null : value));
    },
    del(key) {
      store.delete(String(key));
    },
  };
}

function createNet(options, records) {
  const endpoint = deriveEndpoint(options);
  function assertEndpoint(host, port, transport) {
    if (!endpoint) return;
    if (transport !== 'tcp' || !sameMockHost(host, endpoint.host) || Number(port) !== endpoint.port) {
      throw new Error('host.net: destination is outside the configured endpoint');
    }
  }
  const routes = options.routes || {};
  const udpRoutes = options.udpRoutes || {};

  // Route keys are the test author's spelling of host:port; match them the
  // way the endpoint check does (case- and root-dot-insensitive) so a
  // plugin dialing MAIL.example.test. still lands on the registered route.
  function findRoute(table, host, port) {
    const key = String(host) + ':' + String(port);
    if (table[key]) return table[key];
    for (const candidate of Object.keys(table)) {
      const idx = candidate.lastIndexOf(':');
      if (idx < 0) continue;
      if (Number(candidate.slice(idx + 1)) === Number(port) && sameMockHost(candidate.slice(0, idx), host)) {
        return table[candidate];
      }
    }
    return undefined;
  }

  function connect(opts) {
    const o = opts || {};
    assertEndpoint(o.host, o.port, 'tcp');
    const key = String(o.host) + ':' + String(o.port);
    const handler = findRoute(routes, o.host, o.port);
    if (!handler) throw new Error('mock host: no TCP route registered for ' + key);
    const record = { host: o.host, port: o.port, tls: !!o.tls, timeoutMs: o.timeoutMs, upgraded: false };
    records.connections.push(record);

    let pending = Buffer.alloc(0);
    let clientClosed = false;
    // Implicit TLS occupies the socket before the plugin touches it, so a later
    // in-band upgrade has nothing to upgrade — same refusal as the real host.
    let secure = !!o.tls;
    const writeListeners = [];
    const tlsListeners = [];

    // The fake server drives the connection through this controller.
    const controller = {
      onWrite(fn) {
        writeListeners.push(fn);
      },
      // A server that never registers onTls does not speak TLS, and the upgrade
      // has to fail rather than quietly "succeed" against a peer that never
      // agreed — otherwise a plugin test proves the opposite of what it claims.
      onTls(fn) {
        tlsListeners.push(fn);
      },
      push(bytes) {
        pending = Buffer.concat([pending, typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : toBuffer(bytes)]);
      },
      end() {
        pending = Buffer.alloc(0);
        clientClosed = true;
      },
      isClosed() {
        return clientClosed;
      },
    };
    handler(controller);

    return {
      read(n) {
        if (pending.length === 0) return null;
        const want = Math.max(1, Math.min(Number(n) || pending.length, pending.length));
        const chunk = pending.subarray(0, want);
        pending = pending.subarray(want);
        return chunk.toString('base64');
      },
      startTls(tlsOpts) {
        const want = tlsOpts || {};
        if (secure) throw new Error('mock host: connection already carries TLS');
        if (!tlsListeners.length) throw new Error('mock host: the peer does not accept a TLS upgrade');
        // The host defaults the name to whatever it dialled and refuses a
        // handshake that would verify nothing.
        const serverName = want.serverName || o.host;
        if (!serverName && !want.skipVerify) {
          throw new Error('mock host: starttls needs a serverName to verify against, or skipVerify');
        }
        if (want.rootPem && !/-----BEGIN CERTIFICATE-----/.test(String(want.rootPem))) {
          throw new Error('mock host: rootPem contains no usable certificate');
        }
        let info = {};
        for (const fn of tlsListeners) {
          const answer = fn(Object.assign({ serverName: serverName }, want));
          if (answer) info = Object.assign(info, answer);
        }
        secure = true;
        record.upgraded = true;
        records.tlsUpgrades.push({ host: o.host, port: o.port, serverName: serverName, skipVerify: !!want.skipVerify });
        return {
          version: info.version || 'TLS 1.3',
          cipher: info.cipher || 'TLS_AES_128_GCM_SHA256',
          verified: info.verified === undefined ? !want.skipVerify : !!info.verified,
        };
      },
      write(bytes) {
        const buf = Buffer.from(String(bytes), 'base64');
        for (const fn of writeListeners) fn(buf);
        return buf.length;
      },
      close() {
        clientClosed = true;
        pending = Buffer.alloc(0);
      },
    };
  }

  function udp(opts) {
    const o = opts || {};
    assertEndpoint(o.host, o.port, 'udp');
    const key = String(o.host) + ':' + String(o.port);
    const handler = findRoute(udpRoutes, o.host, o.port);
    if (!handler) throw new Error('mock host: no UDP route registered for ' + key);
    const send = Buffer.from(String(o.send), 'base64');
    records.datagrams.push({ host: o.host, port: o.port, send: send.toString('base64') });
    const reply = handler(send);
    if (reply === null || reply === undefined) return null;
    const buf = toBuffer(reply);
    return buf.subarray(0, o.readMaxBytes || buf.length).toString('base64');
  }

  return { connect, udp };
}

/**
 * Builds a mock `host` object.
 *
 * options.http      { handler, responses, fallback, network } — scripted HTTP
 * options.net       { routes: { 'host:port': controller => {} }, udpRoutes, endpointHost, endpointPort, endpoint }
 * options.config    object backing `host.config.get`
 * options.kv        object of pre-seeded key/value pairs
 * options.now       function returning a fixed timestamp (for signing tests)
 * options.network   shorthand whitelist for host.http
 * options.verbose   echo host.log calls to the console
 */
function createMockHost(options) {
  const opts = options || {};
  const records = { requests: [], logs: [], sleeps: [], connections: [], tlsUpgrades: [], datagrams: [] };
  const kvStore = new Map();
  if (opts.kv) {
    for (const key of Object.keys(opts.kv)) kvStore.set(key, JSON.stringify(opts.kv[key]));
  }
  const config = opts.config || {};
  const httpOptions = Object.assign({}, opts.http);
  if (opts.network && !httpOptions.network) httpOptions.network = opts.network;

  const host = {
    http: createHttp(httpOptions, records.requests, deriveEndpoint(opts.net)),
    crypto: createCrypto(),
    config: {
      get(key) {
        return Object.prototype.hasOwnProperty.call(config, key) ? config[key] : undefined;
      },
    },
    kv: createKv(kvStore),
    log: {
      info(msg) {
        records.logs.push({ level: 'info', message: String(msg) });
        if (opts.verbose) console.log('[plugin:info] ' + msg);
      },
      warn(msg) {
        records.logs.push({ level: 'warn', message: String(msg) });
        if (opts.verbose) console.warn('[plugin:warn] ' + msg);
      },
      error(msg) {
        records.logs.push({ level: 'error', message: String(msg) });
        if (opts.verbose) console.error('[plugin:error] ' + msg);
      },
    },
    util: {
      now: typeof opts.now === 'function' ? opts.now : () => Date.now(),
    },
    net: createNet(opts.net || {}, records),
    sleep(ms) {
      const capped = Math.max(0, Math.min(Number(ms) || 0, 5000));
      records.sleeps.push(capped);
      if (typeof opts.sleep === 'function') opts.sleep(capped);
    },
  };

  // Test-only handles; the real host exposes nothing like this.
  host.mock = {
    requests: records.requests,
    logs: records.logs,
    sleeps: records.sleeps,
    connections: records.connections,
    tlsUpgrades: records.tlsUpgrades,
    datagrams: records.datagrams,
    kv: kvStore,
  };
  return host;
}

/**
 * Loads a plugin directory the way the host does: read manifest.json, compile
 * the entry file and evaluate it with `module`, `exports` and `host` in scope.
 * No `require` is available to the plugin, exactly like in goja.
 */
function loadPlugin(dir, host) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const entry = manifest.entry || 'index.js';
  const code = fs.readFileSync(path.join(dir, entry), 'utf8');
  const mod = { exports: {} };
  const factory = new Function('module', 'exports', 'host', code);
  factory(mod, mod.exports, host);
  return { manifest, plugin: mod.exports };
}

module.exports = { createMockHost, loadPlugin, hostAllowed };
