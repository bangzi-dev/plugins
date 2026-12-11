'use strict';

const { test, expect, describe } = require('bun:test');
const fs = require('node:fs');
const path = require('node:path');

const { checkRegistry } = require('../scripts/check-registry');
const { generateRegistry } = require('../scripts/generate-registry');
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

  // Generation is the only writer of official entries, so regenerating from
  // the committed registry must reproduce it exactly — pins carried forward,
  // updatedAt preserved. Any drift here is a stale committed index.
  test('regenerating reproduces the committed entries', () => {
    const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
    const generated = generateRegistry(registry);
    expect(generated.plugins).toEqual(registry.plugins);
    expect(generated.updatedAt).toBe(registry.updatedAt);
  });

  test('generation carries pins and community entries, and restamps only on change', () => {
    const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
    const community = {
      id: 'notifier-community-demo',
      name: 'Community Demo',
      version: '0.1.0',
      description: 'A hand-carried community entry',
      author: 'someone',
      npmPackage: 'someone/plugin-notifier-community-demo',
      source: 'community',
      kind: 'notifier',
      hostApiVersion: '^1.0.0',
      homepage: 'https://example.com/demo',
    };
    const pin = 'sha256:' + 'a'.repeat(64);
    const existing = {
      version: 2,
      updatedAt: '2000-01-01T00:00:00.000Z',
      plugins: [
        ...registry.plugins.map((entry) => (entry.id === 'notifier-dingtalk' ? { ...entry, integrity: pin } : entry)),
        community,
      ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    };
    const generated = generateRegistry(existing);
    const dingtalk = generated.plugins.filter((entry) => entry.id === 'notifier-dingtalk')[0];
    expect(dingtalk.integrity).toBe(pin);
    expect(generated.plugins.filter((entry) => entry.id === community.id)).toEqual([community]);
    expect(generated.updatedAt).toBe(existing.updatedAt);

    const drifted = {
      ...existing,
      plugins: existing.plugins.map((entry) =>
        entry.id === 'notifier-dingtalk' ? { ...entry, name: 'Stale Name' } : entry,
      ),
    };
    const regenerated = generateRegistry(drifted);
    expect(regenerated.updatedAt).not.toBe(existing.updatedAt);
    expect(regenerated.plugins.filter((entry) => entry.id === 'notifier-dingtalk')[0].name).not.toBe('Stale Name');
  });
});
