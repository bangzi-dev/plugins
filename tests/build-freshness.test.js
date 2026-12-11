'use strict';

const { test, expect, describe } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  bundle,
  auditBundle,
  manifestFor,
  declarationFor,
  packageIds,
  sourceBackedPackages,
  sourceFileFor,
  bannerFor,
  SOURCE_FILES,
  ARTIFACT_FILE,
  MANIFEST_FILE,
} = require('../scripts/build.js');

const PACKAGES = path.join(__dirname, '..', 'packages');

// index.js is generated, so nothing in git pins what a bundle should look like.
// These tests rebuild in memory and compare, which catches both a stale artifact
// and a bundler that does not produce the same bytes twice.
describe('generated bundles', () => {
  const ids = sourceBackedPackages();

  test('packages opt in by carrying one of ' + SOURCE_FILES.join(', '), () => {
    expect(ids.length).toBeGreaterThan(0);
  });

  for (const id of ids) {
    const sourceFile = sourceFileFor(path.join(PACKAGES, id));
    const banner = bannerFor(sourceFile);

    test(`packages/${id}/${ARTIFACT_FILE} is a current build of ${sourceFile}`, async () => {
      const text = await bundle(path.join(PACKAGES, id, sourceFile));
      expect(auditBundle(text)).toEqual([]);
      const onDisk = fs.readFileSync(path.join(PACKAGES, id, ARTIFACT_FILE), 'utf8');
      expect(onDisk.startsWith(banner)).toBe(true);
      expect(onDisk.slice(banner.length)).toBe(text);
    });

    test(`packages/${id} keeps the generated entry and hides ${sourceFile}`, () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGES, id, 'package.json'), 'utf8'));
      const manifest = JSON.parse(fs.readFileSync(path.join(PACKAGES, id, 'manifest.json'), 'utf8'));
      expect(manifest.entry).toBe(ARTIFACT_FILE);
      expect(pkg.main).toBe(ARTIFACT_FILE);
      expect(pkg.files).toContain(ARTIFACT_FILE);
      // The host refuses a package that ships an unexpected file, so the source
      // must stay out of the tarball.
      expect(pkg.files).not.toContain(sourceFile);
      expect(pkg.dependencies || manifest.dependencies).toBeUndefined();
    });
  }
});

// manifest.json is generated from each package's plugin.json declaration (plus
// the npm fields in package.json), so the freshness rule is the bundle's rule: the
// file on disk must be exactly what a build of the committed declaration produces.
// Editing the rendered manifest, or the declaration without rebuilding, fails here
// instead of drifting silently.
describe('generated manifests', () => {
  const ids = packageIds();

  test('every package opts in by carrying a plugin.json declaration', () => {
    expect(ids.length).toBeGreaterThan(0);
  });

  for (const id of ids) {
    test(`packages/${id}/${MANIFEST_FILE} is a current generation of its plugin.json declaration`, () => {
      const dir = path.join(PACKAGES, id);
      const expected = JSON.stringify(manifestFor(dir), null, 2) + '\n';
      expect(fs.readFileSync(path.join(dir, MANIFEST_FILE), 'utf8')).toBe(expected);
    });
  }

  // The declaration's keys are closed: a mistyped host field must fail loudly
  // here instead of being dropped from the generated manifest.
  test('a declaration with an unknown field is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bangzi-decl-'));
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ id: 'demo', permissins: {} }));
    expect(() => declarationFor(dir)).toThrow(/unknown field/);
  });
});
