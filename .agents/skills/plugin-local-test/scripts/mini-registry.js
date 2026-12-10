// Minimal npm-registry stand-in for local Bangzi plugin installs.
//
// Env:
//   PACKS_DIR       directory holding bangzi-dev-plugin-<id>-<version>.tgz
//                   files (required)
//   IDS             comma-separated plugin ids to serve (default: every
//                   pack found in PACKS_DIR)
//   PORT            listen port (default 14873)
//   REGISTRY_JSON   optional path to a registry.json: served verbatim at
//                   /registry.json (so an unpushed branch can be its own
//                   index), and each pack's sha256 is checked against the
//                   entry pin at startup (MATCH/MISMATCH lines).
//
// The host verifies BOTH the sha256 pinned in the index entry and the
// sha512 advertised here, so serve the exact pack files you hashed.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

const PACKS_DIR = process.env.PACKS_DIR;
if (!PACKS_DIR) {
  console.error('error: PACKS_DIR is required');
  process.exit(2);
}
const PORT = Number(process.env.PORT || 14873);
const REGISTRY_JSON = process.env.REGISTRY_JSON || '';

function discoverPacks() {
  const found = new Map();
  for (const file of fs.readdirSync(PACKS_DIR)) {
    const m = /^bangzi-dev-plugin-(.+)-(\d+\.\d+\.\d+)\.tgz$/.exec(file);
    if (m) found.set(m[1], { id: m[1], version: m[2], file });
  }
  return found;
}

const packs = discoverPacks();
const wanted = process.env.IDS
  ? process.env.IDS.split(',').map((s) => s.trim()).filter(Boolean)
  : [...packs.keys()];
const served = new Map();
for (const id of wanted) {
  const pack = packs.get(id);
  if (!pack) {
    console.error(`error: no pack for ${id} in ${PACKS_DIR}`);
    process.exit(2);
  }
  const bytes = fs.readFileSync(path.join(PACKS_DIR, pack.file));
  served.set(id, {
    ...pack,
    bytes,
    integrity: 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64'),
    shasum: crypto.createHash('sha1').update(bytes).digest('hex'),
    sha256: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex'),
  });
}

if (REGISTRY_JSON) {
  const registry = JSON.parse(fs.readFileSync(REGISTRY_JSON, 'utf8'));
  for (const pack of served.values()) {
    const entry = (registry.plugins || []).find((p) => p.id === pack.id);
    const pin = entry && entry.integrity;
    const verdict = pin === pack.sha256 ? 'MATCH' : 'MISMATCH';
    console.log(`pin ${pack.id}@${pack.version}: ${verdict} pack=${pack.sha256} index=${pin || '(no entry)'}`);
  }
} else {
  for (const pack of served.values()) console.log(`serve ${pack.id}@${pack.version} ${pack.sha256}`);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === '/registry.json' && REGISTRY_JSON) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(fs.readFileSync(REGISTRY_JSON));
    return;
  }
  if (pathname.startsWith('/files/')) {
    const file = path.basename(pathname.slice('/files/'.length));
    const pack = [...served.values()].find((p) => p.file === file);
    if (!pack) {
      res.writeHead(404).end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(pack.bytes);
    return;
  }

  const id = pathname.replace('@bangzi-dev/plugin-', '').replace(/^\//, '');
  const pack = served.get(id);
  if (!pack) {
    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}');
    return;
  }
  const body = JSON.stringify({
    name: `@bangzi-dev/plugin-${id}`,
    'dist-tags': { latest: pack.version },
    versions: {
      [pack.version]: {
        name: `@bangzi-dev/plugin-${id}`,
        version: pack.version,
        dist: {
          tarball: `http://127.0.0.1:${PORT}/files/${pack.file}`,
          integrity: pack.integrity,
          shasum: pack.shasum,
        },
      },
    },
  });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(body);
});

server.listen(PORT, '127.0.0.1', () => console.log(`mini-registry on ${PORT} serving: ${[...served.keys()].join(', ')}`));
