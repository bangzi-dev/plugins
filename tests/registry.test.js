'use strict';

const { test, expect, describe } = require('bun:test');
const fs = require('node:fs');
const path = require('node:path');

const { checkRegistry } = require('../scripts/check-registry');
const { KIND_PREFIXES } = require('@bangzi-dev/devkit/validate');

const ROOT = path.join(__dirname, '..');

describe('registry.json', () => {
  test('every entry matches a package directory and vice versa', () => {
    const { errors } = checkRegistry();
    expect(errors).toEqual([]);
  });

  test('entries are sorted and uniquely identified', () => {
    const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
    const ids = registry.plugins.map((entry) => entry.id);
    expect(ids).toEqual(ids.slice().sort());
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('every package on disk is catalogued with the official scope name', () => {
    const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
    const dirs = fs.readdirSync(path.join(ROOT, 'packages'));
    for (const id of dirs) {
      const entry = registry.plugins.filter((plugin) => plugin.id === id)[0];
      expect(entry).toBeDefined();
      expect(entry.npmPackage).toBe('@bangzi-dev/plugin-' + id);
      expect(entry.source).toBe('official');
      // The directory, the manifest id and the registry id are one string,
      // and it carries its kind as a prefix (notifier-*, check-*, theme-*).
      const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'packages', id, 'manifest.json'), 'utf8'));
      expect(manifest.id).toBe(id);
      expect(manifest.id.startsWith(KIND_PREFIXES[manifest.kind])).toBe(true);
    }
  });

  test('every declared icon is a file the index can serve', () => {
    const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
    const withIcon = registry.plugins.filter((entry) => entry.icon);
    expect(withIcon.length).toBeGreaterThan(0);
    for (const entry of withIcon) {
      expect(fs.existsSync(path.join(ROOT, entry.icon))).toBe(true);
    }
  });
});
