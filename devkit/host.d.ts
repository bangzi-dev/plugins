// Type declarations for the Bangzi plugin host API (hostApiVersion 1.x).
//
// The real runtime is goja, not Node: there is no event loop, no module loader
// and no Node built-ins. Everything a plugin can touch is the `host` object
// declared here, and the host enforces the manifest permissions behind every
// call. These declarations exist so editors and `tsc --checkJs` can catch
// typos before a plugin is loaded into the host.
//
// This file is an ambient script (no top-level import/export) so that `host`
// and the entry contracts are global in a plugin's `index.js`.

/** Encoding accepted by the digest and MAC helpers. */
type HostEncoding = 'base64' | 'hex';

/** Options shared by both HTTP verbs. */
interface HostHttpOptions {
  headers?: Record<string, string>;
  /** Request body; ignored by `get`. */
  body?: string;
  /** Per-request timeout, counted against the plugin call budget. */
  timeoutMs?: number;
}

interface HostHttpResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
}

interface HostHttp {
  get(url: string, options?: HostHttpOptions): HostHttpResponse;
  post(url: string, options?: HostHttpOptions): HostHttpResponse;
}

interface HostCrypto {
  /**
   * HMAC-SHA256. `key` and `message` are byte strings: one UTF-16 code unit per
   * byte, so protocol code can sign arbitrary binary data — the output of
   * `base64decode` goes straight in. A code unit above 255 has no byte to stand
   * for and is refused, so convert text with a UTF-8 encoder first.
   */
  hmacSha256(key: string, message: string, encoding?: HostEncoding): string;
  /** SHA-256 over a byte string; see `hmacSha256` for the byte semantics. */
  sha256(message: string, encoding?: HostEncoding): string;
  /** SHA-1 over a byte string. Only for legacy protocols (MySQL native auth). */
  sha1(message: string, encoding?: HostEncoding): string;
  /**
   * MD5 over a byte string. Only for legacy protocols (PostgreSQL md5 auth).
   * Broken as a hash: never sign anything with it.
   */
  md5(message: string, encoding?: HostEncoding): string;
  /**
   * `n` bytes from the host randomness source, 1..1024, rendered like a digest.
   * The sandbox has no entropy of its own and `Math.random` is neither
   * unpredictable nor seeded per process, so a nonce or salt built from it is
   * not one.
   */
  randomBytes(n: number, encoding?: HostEncoding): string;
  /** Base64 of the bytes of a byte string. */
  base64encode(s: string): string;
  /** Decodes base64 into a byte string (one code unit per byte). */
  base64decode(s: string): string;
  /** Percent-encodes a string for use in a URL query or path. */
  urlEncode(s: string): string;
}

interface HostConfig {
  /** Reads a key from this plugin's own configuration namespace only. */
  get(key: string): unknown;
}

interface HostKv {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  del(key: string): void;
}

interface HostLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

interface HostUtil {
  /** Milliseconds since the Unix epoch. */
  now(): number;
}

/** Handle returned by `host.net.connect`. One connection per call. */
interface HostNetConnection {
  /** Reads up to `n` bytes as base64, or `null` at EOF. */
  read(n: number): string | null;
  /** Writes base64-encoded bytes; returns the number of bytes written. */
  write(bytes: string): number;
  close(): void;
}

interface HostNetConnectOptions {
  host: string;
  port: number;
  timeoutMs?: number;
  /** When true the host terminates TLS and the plugin sees a plaintext stream. */
  tls?: boolean;
}

interface HostNetUdpOptions {
  host: string;
  port: number;
  /** Base64 payload of the single outgoing datagram. */
  send: string;
  readMaxBytes?: number;
  timeoutMs?: number;
}

interface HostNet {
  connect(options: HostNetConnectOptions): HostNetConnection;
  /** Single send, single receive; returns base64, or `null` on timeout. */
  udp(options: HostNetUdpOptions): string | null;
}

interface Host {
  http: HostHttp;
  crypto: HostCrypto;
  config: HostConfig;
  kv: HostKv;
  log: HostLog;
  util: HostUtil;
  net: HostNet;
  /** Blocks for `ms` milliseconds, capped at 5000 and charged to the timeout. */
  sleep(ms: number): void;
}

declare const host: Host;

/** CommonJS module object injected by the host when it loads `index.js`. */
declare const module: { exports: unknown };

/** Event type delivered to notifier plugins. */
type BangziEventType = 'down' | 'up' | 'recovered' | 'test';

interface BangziMonitor {
  id?: string;
  name?: string;
  url?: string;
  kind?: string;
}

interface BangziCheck {
  status?: string;
  latencyMs?: number | null;
  statusCode?: number | null;
  error?: string | null;
}

interface BangziIncident {
  startedAt?: string;
  consecutiveFailures?: number;
}

interface BangziEvent {
  type: BangziEventType;
  monitor: BangziMonitor;
  check: BangziCheck;
  incident?: BangziIncident;
  /** ISO-8601 timestamp. */
  occurredAt: string;
  /** Location label of the reporting probe; absent for the local probe. */
  probe?: string;
}

interface BangziNotifierResult {
  ok: boolean;
  message?: string;
}

interface BangziNotifierPlugin {
  /** Sends one notification; returns `{ok:true}` or throws on failure. */
  notify(event: BangziEvent, config: Record<string, unknown>): BangziNotifierResult;
  /** Sends a test message; returns `{ok:true, message}`. */
  test(config: Record<string, unknown>): BangziNotifierResult;
}

interface BangziCheckContext {
  /** `host:port` of the monitored service. */
  target: string;
  config: Record<string, unknown>;
  timeoutMs?: number;
}

interface BangziCheckResult {
  ok: boolean;
  latencyMs: number;
  message: string;
}

interface BangziCheckPlugin {
  check(ctx: BangziCheckContext): BangziCheckResult;
}
