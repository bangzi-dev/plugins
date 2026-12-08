// MongoDB check plugin.
//
// Speaks OP_MSG (opcode 2013) with hand-rolled BSON over host.net.connect:
// `hello` handshake, optional SCRAM-SHA-256 authentication and a `ping`
// command. Byte, reader and SCRAM helpers come from @bangzi-dev/plugin-runtime,
// which scripts/build.js inlines into index.js. The message envelope and the
// BSON codec stay here — they are what makes this protocol MongoDB's.

import rt = require('@bangzi-dev/plugin-runtime');

type Bytes = number[];
type PacketReader = ReturnType<typeof rt.createReader>;

const DEFAULT_PORT = 27017;
const OP_MSG = 2013;

// A decoded command document. Every reply field is read for one of two or three
// purposes, so the value stays a union rather than being widened to any: that is
// what keeps `doc.ok === 1` an honest comparison instead of a free pass.
type BsonValue = string | number | boolean | null | BsonDoc | BsonValue[] | Binary;

interface BsonDoc {
  [key: string]: BsonValue;
}

// A BSON binary element, which is where the SASL payloads ride.
interface Binary {
  subtype: number;
  bytes: Bytes;
}

interface MongoConfig {
  username?: string;
  password?: string;
  authSource?: string;
  database?: string;
  tls?: boolean;
}

// BSON is little-endian throughout, unlike the PostgreSQL protocol.
function cstring(name: string): Bytes {
  return rt.utf8Encode(name).concat([0]);
}

function bsonInt32(name: string, value: number): Bytes {
  return [0x10].concat(cstring(name)).concat(rt.int32LE(value));
}

function bsonString(name: string, value: string): Bytes {
  const bytes = rt.utf8Encode(value);
  return [0x02].concat(cstring(name)).concat(rt.int32LE(bytes.length + 1)).concat(bytes).concat([0]);
}

function bsonBinary(name: string, subtype: number, bytes: Bytes): Bytes {
  return [0x05].concat(cstring(name)).concat(rt.int32LE(bytes.length)).concat([subtype]).concat(bytes);
}

function bsonDocument(elements: Bytes[]): Bytes {
  let body: Bytes = [];
  for (let i = 0; i < elements.length; i++) body = body.concat(elements[i]);
  return rt.int32LE(body.length + 5).concat(body).concat([0]);
}

function decodeBsonValue(bytes: Bytes, offset: number, type: number): { value: BsonValue; next: number } {
  if (type === 0x01) return { value: rt.readDoubleLE(bytes, offset), next: offset + 8 };
  if (type === 0x02 || type === 0x0d || type === 0x0e) {
    const length = rt.readInt32LE(bytes, offset);
    return { value: rt.utf8Decode(bytes.slice(offset + 4, offset + 4 + length - 1)), next: offset + 4 + length };
  }
  if (type === 0x03) {
    const nested = decodeDocument(bytes, offset);
    return { value: nested.doc, next: nested.next };
  }
  if (type === 0x04) {
    const nested = decodeDocument(bytes, offset);
    const items: BsonValue[] = [];
    const keys = Object.keys(nested.doc);
    for (let i = 0; i < keys.length; i++) items.push(nested.doc[keys[i]]);
    return { value: items, next: nested.next };
  }
  if (type === 0x05) {
    const length = rt.readInt32LE(bytes, offset);
    const binary: Binary = { subtype: bytes[offset + 4], bytes: bytes.slice(offset + 5, offset + 5 + length) };
    return { value: binary, next: offset + 5 + length };
  }
  if (type === 0x06 || type === 0x0a || type === 0xff || type === 0x7f) return { value: null, next: offset };
  if (type === 0x07) return { value: rt.hexEncode(bytes.slice(offset, offset + 12)), next: offset + 12 };
  if (type === 0x08) return { value: bytes[offset] === 1, next: offset + 1 };
  if (type === 0x09) return { value: rt.readInt64LE(bytes, offset), next: offset + 8 };
  if (type === 0x10) return { value: rt.readInt32LE(bytes, offset), next: offset + 4 };
  if (type === 0x11) return { value: rt.readInt64LE(bytes, offset + 4), next: offset + 8 };
  if (type === 0x12) return { value: rt.readInt64LE(bytes, offset), next: offset + 8 };
  if (type === 0x13) return { value: null, next: offset + 16 };
  throw new Error('unsupported BSON type 0x' + type.toString(16));
}

function decodeDocument(bytes: Bytes, start: number): { doc: BsonDoc; next: number } {
  const length = rt.readInt32LE(bytes, start);
  const end = start + length;
  const doc: BsonDoc = {};
  let offset = start + 4;
  while (offset < end - 1) {
    const type = bytes[offset];
    offset++;
    let nameEnd = offset;
    while (bytes[nameEnd] !== 0) nameEnd++;
    const name = rt.utf8Decode(bytes.slice(offset, nameEnd));
    const field = decodeBsonValue(bytes, nameEnd + 1, type);
    doc[name] = field.value;
    offset = field.next;
  }
  return { doc: doc, next: end };
}

function buildOpMsg(requestId: number, document: Bytes): Bytes {
  // flagBits (0) followed by one kind-0 section holding the command document.
  const body = [0, 0, 0, 0, 0].concat(document);
  return rt.int32LE(body.length + 16)
    .concat(rt.int32LE(requestId))
    .concat(rt.int32LE(0))
    .concat(rt.int32LE(OP_MSG))
    .concat(body);
}

function readOpMsg(reader: PacketReader): BsonDoc {
  const header = reader.readExact(16);
  if (!header) throw new Error('connection closed while reading a MongoDB message header');
  const total = rt.readInt32LE(header, 0);
  const opcode = rt.readInt32LE(header, 12);
  if (opcode !== OP_MSG) throw new Error('unexpected MongoDB opcode ' + opcode);
  if (total < 16 || total > rt.MAX_MESSAGE_BYTES) throw new Error('implausible MongoDB message length ' + total);

  const body = reader.readExact(total - 16);
  if (!body) throw new Error('truncated MongoDB message');

  let offset = 4; // flagBits
  while (offset < body.length) {
    const kind = body[offset];
    offset++;
    if (kind === 0) return decodeDocument(body, offset).doc;
    if (kind === 1) {
      offset += rt.readInt32LE(body, offset);
      continue;
    }
    throw new Error('unsupported OP_MSG section kind ' + kind);
  }
  throw new Error('OP_MSG reply carried no body section');
}

function commandOk(doc: BsonDoc): boolean {
  const ok = doc.ok;
  return ok === 1 || ok === true || ok === 1.0;
}

function describeError(doc: BsonDoc): string {
  const message = String(doc.errmsg || doc.error || 'command failed');
  return doc.code ? message + ' (code ' + String(doc.code) + ')' : message;
}

function runCommand(conn: HostNetConnection, reader: PacketReader, requestId: number, elements: Bytes[]): BsonDoc {
  conn.write(rt.base64Encode(buildOpMsg(requestId, bsonDocument(elements))));
  const doc = readOpMsg(reader);
  if (!commandOk(doc)) throw new Error('MongoDB error: ' + describeError(doc));
  return doc;
}

function payloadOf(doc: BsonDoc): string {
  const payload = doc.payload as Binary | undefined;
  if (!payload || !payload.bytes) throw new Error('MongoDB SASL reply carried no payload');
  return rt.utf8Decode(payload.bytes);
}

function authenticate(conn: HostNetConnection, reader: PacketReader, config: MongoConfig, requestId: number): void {
  const user = String(config.username);
  const password = config.password ? String(config.password) : '';
  const authSource = config.authSource ? String(config.authSource) : 'admin';

  const clientNonce = rt.scramNonce();
  const clientFirstBare = 'n=' + rt.escapeSaslName(user) + ',r=' + clientNonce;
  const clientFirst = 'n,,' + clientFirstBare;

  const start = runCommand(conn, reader, requestId, [
    bsonInt32('saslStart', 1),
    bsonString('mechanism', 'SCRAM-SHA-256'),
    bsonBinary('payload', 0, rt.utf8Encode(clientFirst)),
    bsonString('$db', authSource),
  ]);

  const serverFirst = payloadOf(start);
  const final = rt.scramFinal({ clientNonce: clientNonce, clientFirstBare: clientFirstBare }, serverFirst, password);
  const clientFinal = final.withoutProof + ',p=' + rt.base64Encode(final.clientProof);

  const conversationId = start.conversationId as number | undefined;
  if (conversationId === undefined || conversationId === null) throw new Error('MongoDB did not return a conversationId');

  let reply = runCommand(conn, reader, requestId + 1, [
    bsonInt32('saslContinue', 1),
    bsonInt32('conversationId', conversationId),
    bsonBinary('payload', 0, rt.utf8Encode(clientFinal)),
    bsonString('$db', authSource),
  ]);

  // The server signature only ever arrives on this first saslContinue reply.
  // MongoDB closes the conversation on a further saslContinue that carries an
  // empty payload, and that closing reply has no v= in it, so the check has to
  // happen here rather than after the conversation ends.
  const finalFields = rt.parseScram(payloadOf(reply));
  if (!finalFields.v || rt.hexEncode(rt.base64Decode(finalFields.v)) !== rt.hexEncode(final.serverSignature)) {
    throw new Error('SCRAM server signature mismatch');
  }

  for (let round = 0; round < 4 && reply.done !== true; round++) {
    reply = runCommand(conn, reader, requestId + 2 + round, [
      bsonInt32('saslContinue', 1),
      bsonInt32('conversationId', conversationId),
      bsonBinary('payload', 0, []),
      bsonString('$db', authSource),
    ]);
  }
  if (reply.done !== true) throw new Error('MongoDB left the SCRAM conversation open');
}

function check(ctx: BangziCheckContext): BangziCheckResult {
  const started = host.util.now();
  const config = ((ctx && ctx.config) || {}) as MongoConfig;
  const target = rt.parseTarget(ctx.target, DEFAULT_PORT);
  const timeoutMs = rt.clampTimeoutMs(ctx);
  const database = config.database ? String(config.database) : 'admin';

  if (config.username && !config.password) throw new Error('check-mongodb: password is required when a username is set');

  const conn = host.net.connect({ host: target.host, port: target.port, timeoutMs: timeoutMs, tls: !!config.tls });
  try {
    const reader = rt.createReader(conn);
    const hello = runCommand(conn, reader, 1, [bsonInt32('hello', 1), bsonString('$db', 'admin')]);

    if (config.username) authenticate(conn, reader, config, 10);

    runCommand(conn, reader, 20, [bsonInt32('ping', 1), bsonString('$db', database)]);

    const version = hello.maxWireVersion !== undefined ? ' (maxWireVersion ' + String(hello.maxWireVersion) + ')' : '';
    return {
      ok: true,
      latencyMs: host.util.now() - started,
      // A mongod started with --auth still answers hello and ping with no
      // credentials, so an up on its own cannot tell the operator that the
      // account worked. Say which of the two cases this is.
      message:
        'hello + ping ok on ' + database + version + (config.username ? ', authenticated as ' + config.username : ', unauthenticated'),
    };
  } finally {
    conn.close();
  }
}

const plugin: BangziCheckPlugin = { check: check };

export = plugin;
