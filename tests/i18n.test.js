'use strict';

const { test, expect, describe } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { validateDir } = require('@bangzi-dev/devkit/validate');
const {
  MAX_LOCALES,
  localeChain,
  pickLocalized,
  localize,
  validateI18n,
  i18nEqual,
  hasEasternScript,
} = require('@bangzi-dev/devkit/i18n');
const { checkRegistry } = require('../scripts/check-registry');

const PACKAGES = path.join(__dirname, '..', 'packages');

function manifestFor(id) {
  return JSON.parse(fs.readFileSync(path.join(PACKAGES, id, 'manifest.json'), 'utf8'));
}

function documentFor(overrides) {
  return Object.assign(
    {
      kind: 'notifier',
      name: 'Demo',
      description: 'A demo plugin',
      configSchema: { type: 'object', properties: { token: { title: 'Token', description: 'The bot token' } } },
    },
    overrides
  );
}

function writePackage(dir, manifest) {
  const base = {
    id: 'notifier-demo',
    name: 'Demo',
    version: '1.0.0',
    hostApiVersion: '^1.0.0',
    kind: 'notifier',
    description: 'A demo plugin',
    entry: 'index.js',
    permissions: { network: ['api.example.com'] },
    configSchema: { type: 'object', properties: { token: { title: 'Token', description: 'The bot token' } } },
  };
  const files = {
    'package.json': {
      name: '@bangzi-dev/plugin-notifier-demo',
      version: '1.0.0',
      files: ['package.json', 'manifest.json', 'index.js', 'README.md'],
    },
    'manifest.json': Object.assign({}, base, manifest),
    'index.js':
      "module.exports = { notify: function (e, c) { host.http.post('https://api.example.com/hook', { body: '{}' }); return { ok: true }; }, test: function (c) { return { ok: true }; } };",
    'README.md': '# Demo\n',
  };
  fs.mkdirSync(dir, { recursive: true });
  for (const name of Object.keys(files)) {
    const content = typeof files[name] === 'string' ? files[name] : JSON.stringify(files[name], null, 2);
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bangzi-i18n-'));
}

function errorsFor(i18n, document) {
  return validateI18n(i18n, document, 'manifest.i18n').errors.join(' ');
}

describe('i18n lookup', () => {
  test('a region falls back on its language, never on a sibling region', () => {
    const table = { zh: { name: '钉钉', description: '推送告警' }, 'zh-TW': { name: '釘釘' } };
    expect(pickLocalized(table, 'zh-CN').name).toBe('钉钉');
    expect(pickLocalized(table, 'zh-TW').name).toBe('釘釘');
    // A Traditional reader is never served Simplified text: the chain skips the
    // sibling region and lands on the language both variants share.
    expect(localeChain('zh-Hant-TW')).toEqual(['zh-Hant-TW', 'zh-Hant', 'zh']);
    expect(pickLocalized(table, 'zh-Hant-TW').name).toBe('钉钉');
  });

  test('each field falls back on its own', () => {
    const table = { zh: { name: '钉钉' } };
    const picked = pickLocalized(table, 'zh');
    expect(picked.name).toBe('钉钉');
    expect(picked.description).toBeNull();
  });

  test('enum label keys must be declared enum values, in every locale and at the root', () => {
    const doc = documentFor({ configSchema: { type: 'object', properties: { mode: { enum: ['a', 'b'] }, token: { type: 'string', title: 'Token' } } } });
    expect(errorsFor({ zh: { config: { mode: { enumLabels: { a: '甲' } } } } }, doc)).toBe('');
    expect(errorsFor({ zh: { config: { mode: { enumLabels: { c: '丙' } } } } }, doc)).toMatch(/is not one of the property enum values/);
    expect(errorsFor({ zh: { config: { mode: { enumLabels: { a: 'x'.repeat(81) } } } } }, doc)).toMatch(/must fit in 80/);
    expect(errorsFor({ zh: { config: { token: { enumLabels: { a: '甲' } } } } }, doc)).toMatch(/requires the property to declare enum values/);
  });

  test('root enum labels are judged even with no i18n table, and empty or blank labels fail', () => {
    const doc = documentFor({ configSchema: { type: 'object', properties: { mode: { enum: ['a', 'b'], enumLabels: { c: '丙' } } } } });
    expect(errorsFor(undefined, doc)).toMatch(/is not one of the property enum values/);
    const blank = documentFor({ configSchema: { type: 'object', properties: { mode: { enum: ['a'], enumLabels: { a: '   ' } } } } });
    expect(errorsFor(undefined, blank)).toMatch(/must be a non-empty string/);
    expect(errorsFor({ zh: { config: { mode: { enumLabels: {} } } } }, documentFor({ configSchema: { type: 'object', properties: { mode: { enum: ['a'] } } } }))).toMatch(/is empty/);
  });

  test('a non-object enumLabels table and an untranslated copy are reported', () => {
    const doc = documentFor({ configSchema: { type: 'object', properties: { mode: { enum: ['a'], enumLabels: { a: 'Alpha' } } } } });
    expect(errorsFor({ zh: { config: { mode: { enumLabels: '甲' } } } }, doc)).toMatch(/must be an object keyed by enum value/);
    const report = validateI18n({ zh: { config: { mode: { enumLabels: { a: 'Alpha' } } } } }, doc, 'manifest.i18n');
    expect(report.errors).toEqual([]);
    expect(report.warnings.join(' ')).toMatch(/enumLabels\.a is identical to the English schema/);
  });

  test('conditional field references must name a sibling and a declared value', () => {
    const doc = documentFor({
      configSchema: {
        type: 'object',
        properties: {
          mentioning: { enum: ['nobody', 'specify-mobiles'] },
          atMobiles: { type: 'array', 'x-show-when': { mentioning: 'specify-mobiles' } },
        },
      },
    });
    expect(errorsFor(undefined, doc)).toBe('');
    const badSibling = documentFor({
      configSchema: { type: 'object', properties: { atMobiles: { type: 'array', 'x-show-when': { nope: 'x' } } } },
    });
    expect(errorsFor(undefined, badSibling)).toMatch(/references unknown property/);
    const badValue = documentFor({
      configSchema: {
        type: 'object',
        properties: {
          mentioning: { enum: ['nobody'] },
          atMobiles: { type: 'array', 'x-required-when': { mentioning: 'specify-mobiles' } },
        },
      },
    });
    expect(errorsFor(undefined, badValue)).toMatch(/is not one of mentioning enum values/);
  });

  test('a language the table does not carry yields nothing', () => {
    expect(pickLocalized({ zh: { name: '钉钉' } }, 'ja')).toEqual({ name: null, description: null, config: {} });
  });

  test('localize overlays the fields a reader asked for and nothing else', () => {
    const manifest = manifestFor('notifier-dingtalk');
    const zh = localize(manifest, 'zh');
    expect(zh.name).toBe(manifest.i18n.zh.name);
    expect(zh.configSchema.properties.accessToken.title).toBe(manifest.i18n.zh.config.accessToken.title);
    expect(zh.configSchema.properties.accessToken.format).toBe(manifest.configSchema.properties.accessToken.format);
    expect(zh.configSchema.type).toBe('object');
    // The English document is the fallback for every other reader, so the overlay
    // must not become the edit that quietly changes it.
    expect(manifest.name).toBe('DingTalk Group Robot');
    expect(manifest.configSchema.properties.accessToken.title).toBe('Access Token');
  });

  test('enum labels overlay per value: locale wins, English root fills the rest', () => {
    const manifest = manifestFor('notifier-dingtalk');
    const zh = localize(manifest, 'zh');
    const labels = zh.configSchema.properties.mentioning.enumLabels;
    expect(labels['specify-mobiles']).toBe('指定手机号');
    expect(labels.nobody).toBe('不 @');
    expect(manifest.configSchema.properties.mentioning.enumLabels['specify-mobiles']).toBe('Mention mobile list');
    const partialDoc = localize({ name: 'Demo', configSchema: { type: 'object', properties: { mode: { enum: ['a', 'b'], enumLabels: { a: 'A', b: 'B' } } } }, i18n: { zh: { config: { mode: { enumLabels: { a: '甲' } } } } } }, 'zh');
    expect(partialDoc.configSchema.properties.mode.enumLabels).toEqual({ a: '甲', b: 'B' });
    const partial = localize(manifest, 'ja');
    expect(partial.configSchema.properties.mentioning.enumLabels['specify-mobiles']).toBe('Mention mobile list');
  });

  test('enum labels merge along the locale chain per value', () => {
    const table = {
      zh: { config: { mode: { enumLabels: { a: '甲', b: '乙' } } } },
      'zh-CN': { config: { mode: { enumLabels: { a: '甲一' } } } },
    };
    const picked = pickLocalized(table, 'zh-CN');
    expect(picked.config.mode.enumLabels).toEqual({ a: '甲一', b: '乙' });
  });

  test('a property or enum value named like an Object member stays an ordinary entry', () => {
    const table = JSON.parse('{"zh":{"config":{"__proto__":{"title":"污染"},"mode":{"enumLabels":{"toString":"标签"}}}}}');
    const picked = pickLocalized(table, 'zh');
    expect({}.title).toBeUndefined();
    expect(picked.config.mode.enumLabels.toString).toBe('标签');
  });

  test('localize returns the document itself when no locale applies', () => {
    const manifest = manifestFor('notifier-bark');
    expect(localize(manifest, 'de')).toBe(manifest);
    expect(localize({ name: 'Plain' }, 'zh')).toEqual({ name: 'Plain' });
  });
});

describe('i18n rules', () => {
  test('every locale is optional and any subset is valid', () => {
    expect(errorsFor({ ja: { name: '_demo' } }, documentFor())).toBe('');
    expect(errorsFor({ zh: { name: '演示' }, 'pt-BR': { description: 'Um plugin' } }, documentFor())).toBe('');
  });

  test('the table has to be an object of locale blocks', () => {
    expect(errorsFor([], documentFor())).toMatch(/keyed by locale tag/);
    expect(errorsFor({ zh: '演示' }, documentFor())).toMatch(/must be an object/);
    expect(errorsFor({ zh: {} }, documentFor())).toMatch(/is empty/);
    expect(errorsFor({}, documentFor())).toMatch(/omit the field/);
  });

  test('a locale tag is a language with an optional script and region', () => {
    expect(errorsFor({ zh: { name: '演示' } }, documentFor())).toBe('');
    expect(errorsFor({ 'zh-CN': { name: '演示' } }, documentFor())).toBe('');
    expect(errorsFor({ 'zh-Hans-CN': { name: '演示' } }, documentFor())).toBe('');
    expect(errorsFor({ 'zh-cn': { name: '演示' } }, documentFor())).toMatch(/is not a locale tag/);
    expect(errorsFor({ '中文': { name: '演示' } }, documentFor())).toMatch(/is not a locale tag/);
  });

  test('English belongs to the root fields, not to the table', () => {
    expect(errorsFor({ en: { name: 'Demo' } }, documentFor())).toMatch(/duplicates the root fields/);
    expect(errorsFor({ 'en-GB': { name: 'Demo' } }, documentFor())).toMatch(/duplicates the root fields/);
  });

  test('only the fields a console can localize are accepted', () => {
    expect(errorsFor({ zh: { title: '演示' } }, documentFor())).toMatch(/must only contain name, description, config/);
    expect(errorsFor({ zh: { name: '' } }, documentFor())).toMatch(/must be a non-empty string/);
    expect(errorsFor({ zh: { config: 'token' } }, documentFor())).toMatch(/keyed by configSchema property/);
    expect(errorsFor({ zh: { config: { token: { label: '令牌' } } } }, documentFor())).toMatch(/must only contain title, description/);
    expect(errorsFor({ zh: { config: { token: {} } } }, documentFor())).toMatch(/config\.token is empty/);
  });

  test('a config label has to name a field that exists', () => {
    // A renamed schema property otherwise loses its translation in silence, which is
    // the one mistake in this table an author cannot see in the UI.
    expect(errorsFor({ zh: { config: { tokn: { title: '令牌' } } } }, documentFor())).toMatch(/is not a property of configSchema/);
    expect(errorsFor({ zh: { config: { token: { title: '令牌' } } } }, documentFor())).toBe('');
  });

  test('a theme has no config form to localize', () => {
    const theme = documentFor({ kind: 'theme', configSchema: undefined });
    expect(errorsFor({ zh: { name: '主题', config: { token: { title: '令牌' } } } }, theme)).toMatch(/not allowed for a theme/);
    expect(errorsFor({ zh: { name: '主题' } }, theme)).toBe('');
  });

  test('the table is bounded', () => {
    const wide = {};
    for (let i = 0; i < MAX_LOCALES + 2; i++) wide['l' + i] = { name: 'x' };
    expect(errorsFor(wide, documentFor())).toMatch(/must not list more than 16 locales/);
  });

  test('a translation that repeats the English is a warning, not a failure', () => {
    const report = validateI18n({ zh: { name: 'Demo', config: { token: { title: 'Token' } } } }, documentFor(), 'manifest.i18n');
    expect(report.errors).toEqual([]);
    expect(report.warnings.join(' ')).toMatch(/identical to the English root field/);
    expect(report.warnings.join(' ')).toMatch(/identical to the English schema/);
  });

  test('a root field carrying two languages is what the table is for', () => {
    const report = validateI18n({ zh: { name: '演示' } }, documentFor({ name: 'Demo (演示)' }), 'manifest.i18n');
    expect(report.errors).toEqual([]);
    expect(report.warnings.join(' ')).toMatch(/carries translated text/);
    expect(hasEasternScript('Demo (演示)')).toBe(true);
    expect(hasEasternScript('DingTalk Group Robot')).toBe(false);
  });

  test('an empty or absent table compares equal to nothing', () => {
    expect(i18nEqual(undefined, undefined)).toBe(true);
    expect(i18nEqual({ zh: { name: 'a' } }, { zh: { name: 'a' } })).toBe(true);
    expect(i18nEqual({ zh: { name: 'a', description: undefined } }, { zh: { name: 'a' } })).toBe(true);
    expect(i18nEqual({ zh: { name: 'a' } }, { zh: { name: 'b' } })).toBe(false);
    expect(i18nEqual({ zh: { name: 'a' } }, undefined)).toBe(false);
  });
});

describe('i18n in this repository', () => {
  const ids = fs
    .readdirSync(PACKAGES)
    .filter((name) => fs.statSync(path.join(PACKAGES, name)).isDirectory())
    .sort();

  test('every package carries a Chinese table and validates against it', () => {
    let withConfigLabels = 0;
    for (const id of ids) {
      const manifest = manifestFor(id);
      expect(typeof manifest.i18n.zh.name).toBe('string');
      expect(typeof manifest.i18n.zh.description).toBe('string');
      if (manifest.i18n.zh.config) withConfigLabels++;
      expect(validateDir(path.join(PACKAGES, id)).errors).toEqual([]);
    }
    // Sparse coverage is legal, but content that decayed to names only would prove
    // nothing about the config-form half of the contract.
    expect(withConfigLabels).toBeGreaterThanOrEqual(6);
  });

  test('no English field still carries translated text', () => {
    for (const id of ids) {
      const manifest = manifestFor(id);
      expect(hasEasternScript(manifest.name)).toBe(false);
      expect(hasEasternScript(manifest.description)).toBe(false);
    }
  });

  test('the index carries the same tables as the packages', () => {
    const registry = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'registry.json'), 'utf8'));
    for (const entry of registry.plugins) {
      expect(i18nEqual(manifestFor(entry.id).i18n, entry.i18n)).toBe(true);
    }
    expect(checkRegistry().errors).toEqual([]);
  });

  test('the validator rejects a manifest whose table breaks the contract', () => {
    const report = validateDir(writePackage(tempDir(), { i18n: { en: { name: 'Demo' } } }));
    expect(report.errors.join(' ')).toMatch(/duplicates the root fields/);
    const stale = validateDir(writePackage(tempDir(), { i18n: { zh: { config: { typo: { title: '令牌' } } } } }));
    expect(stale.errors.join(' ')).toMatch(/is not a property of configSchema/);
    const clean = validateDir(writePackage(tempDir(), { i18n: { zh: { name: '演示' } } }));
    expect(clean.errors).toEqual([]);
    // Root labels with no i18n table at all: judged by validateDir's path too.
    const badRoot = validateDir(writePackage(tempDir(), { configSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['a'], enumLabels: { b: 'Bee' } } } } }));
    expect(badRoot.errors.join(' ')).toMatch(/is not one of the property enum values/);
  });
});
