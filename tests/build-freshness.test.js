'use strict';

const { test, expect, describe } = require('bun:test');
const fs = require('node:fs');
const path = require('node:path');

const { bundle, auditBundle, sourceBackedPackages, SOURCE_FILE, ARTIFACT_FILE, BANNER } = require('../scripts/build.js');

const PACKAGES = path.join(__dirname, '..', 'packages');

// index.js is generated, so nothing in git pins what a bundle should look like.
// These tests rebuild in memory and compare, which catches both a stale artifact
// and a bundler that does not produce the same bytes twice.
describe('generated bundles', () => {
  const ids = sourceBackedPackages();

  test('packages opt in by carrying a ' + SOURCE_FILE, () => {
    expect(ids.length).toBeGreaterThan(0);
  });

  for (const id of ids) {
    test(`packages/${id}/${ARTIFACT_FILE} is a current build of ${SOURCE_FILE}`, async () => {
      const text = await bundle(path.join(PACKAGES, id, SOURCE_FILE));
      expect(auditBundle(text)).toEqual([]);
      const onDisk = fs.readFileSync(path.join(PACKAGES, id, ARTIFACT_FILE), 'utf8');
      expect(onDisk.startsWith(BANNER)).toBe(true);
      expect(onDisk.slice(BANNER.length)).toBe(text);
    });

    test(`packages/${id} keeps the generated entry and hides ${SOURCE_FILE}`, () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGES, id, 'package.json'), 'utf8'));
      const manifest = JSON.parse(fs.readFileSync(path.join(PACKAGES, id, 'manifest.json'), 'utf8'));
      expect(manifest.entry).toBe(ARTIFACT_FILE);
      expect(pkg.main).toBe(ARTIFACT_FILE);
      expect(pkg.files).toContain(ARTIFACT_FILE);
      // The host refuses a package that ships an unexpected file, so the source
      // must stay out of the tarball.
      expect(pkg.files).not.toContain(SOURCE_FILE);
      expect(pkg.dependencies || manifest.dependencies).toBeUndefined();
    });
  }
});
