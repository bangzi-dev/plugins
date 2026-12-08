'use strict';

const { test, expect, describe } = require('bun:test');
const fs = require('node:fs');
const path = require('node:path');

const { bundle, auditBundle, sourceBackedPackages, sourceFileFor, bannerFor, SOURCE_FILES, ARTIFACT_FILE } = require('../scripts/build.js');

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
      const source = fs.readFileSync(path.join(PACKAGES, id, sourceFile), 'utf8');
      const text = await bundle(path.join(PACKAGES, id, sourceFile));
      expect(auditBundle(text, source)).toEqual([]);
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
