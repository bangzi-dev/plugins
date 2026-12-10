'use strict';

const { test, expect, describe } = require('bun:test');
const fs = require('node:fs');
const path = require('node:path');

const { integrityProblemFor, SUPPORTED_VERSION } = require('../scripts/check-registry');
const { sha256, ordered, ENTRY_ORDER } = require('../scripts/update-integrity');

const ROOT = path.join(__dirname, '..');
const PIN = 'sha256:' + 'a'.repeat(64);

describe('the integrity pin', () => {
  test('is the sha256 of the packed bytes, in the shape the host parses', () => {
    // Precomputed with `shasum -a 256`; the host compares this string byte for
    // byte, so the shape is part of the contract.
    expect(sha256(Buffer.from('hello'))).toBe(
      'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
    );
  });

  test('sits next to the version it pins, and unknown keys survive a rewrite', () => {
    const entry = {
      id: 'notifier-bark',
      version: '1.1.0',
      hostApiVersion: '^1.0.0',
      homepage: 'https://example.invalid',
      somethingNew: 'kept',
    };
    const rewritten = ordered({ ...entry, integrity: PIN });
    expect(Object.keys(rewritten)).toEqual(['id', 'version', 'hostApiVersion', 'integrity', 'homepage', 'somethingNew']);
    expect(rewritten.somethingNew).toBe('kept');
  });

  test('every field the catalogue is read for keeps its place', () => {
    // A field added to ENTRY_ORDER and forgotten in the entries would silently
    // move to the end of every rewritten entry, which is a whole-file diff.
    const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
    for (const entry of registry.plugins) {
      for (const key of Object.keys(entry)) {
        expect(ENTRY_ORDER).toContain(key);
      }
    }
  });

  test('is required from schema version 2 on', () => {
    expect(SUPPORTED_VERSION).toBeGreaterThanOrEqual(2);
    expect(integrityProblemFor({ id: 'x' }, 2)).toBeTruthy();
    expect(integrityProblemFor({ id: 'x' }, 2)).toContain('needs integrity');
  });

  test('is optional in the version 1 index that predates it', () => {
    expect(integrityProblemFor({ id: 'x' }, 1)).toBeNull();
    expect(integrityProblemFor({ id: 'x', integrity: PIN }, 1)).toBeNull();
  });

  test('is rejected in any version when it is not sha256:<64 hex>', () => {
    for (const value of ['sha512:' + 'a'.repeat(128), 'sha256:short', 'sha256:' + 'A'.repeat(64), 'nonsense']) {
      for (const version of [1, 2]) {
        expect(integrityProblemFor({ id: 'x', integrity: value }, version)).toBeTruthy();
      }
    }
  });
});

describe('registry.json', () => {
  test('declares the schema this repository maintains', () => {
    const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
    expect(registry.version).toBe(SUPPORTED_VERSION);
  });

  test('pins every entry, so no install is unpinned', () => {
    const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
    for (const entry of registry.plugins) {
      expect(integrityProblemFor(entry, registry.version)).toBeNull();
      expect(entry.integrity).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });
});
