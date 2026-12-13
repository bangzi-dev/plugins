'use strict';

// Reference semantics for a plugin's optional `i18n` table.
//
// The table lets a plugin carry a title, a description and config-form labels per
// language. Two rules shape it, and they come from what a plugin author can
// actually maintain: every field is optional, because a translation nobody reviews
// is worse than the English it replaced; and the English lives in the root fields
// rather than in an `en` key, so there is exactly one source of truth per string.
//
// Resolution is a browser concern — the console holds the language setting and the
// host holds none — so this file is the contract's only executable statement of it,
// shared by the validator, the tests and whoever implements the host side.

const MAX_LOCALES = 16;
// A card has one line for a name and two for a description. Past this the text is
// either a paragraph that belongs in the README or a paste of the wrong field.
const MAX_TEXT_LENGTH = 400;
// language[-Script][-REGION]: `zh`, `zh-TW`, `zh-Hans-CN`. No variants beyond the
// region subtag, which would name a dialect no console offers a switch for.
const LOCALE_TAG = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2})?$/;
const I18N_FIELDS = ['name', 'description', 'config'];
const CONFIG_I18N_FIELDS = ['title', 'description'];
// Display labels for enum options, keyed by the stored enum value. The English
// labels live on the schema property itself (`enumLabels` next to `enum`); a
// locale block overrides them per value. Fallback is per value, like every
// other field: locale chain, then the English root labels, then the raw value
// (the console renders String(option) when no label exists at all).
const MAX_ENUM_LABEL_LENGTH = 80;

// Validate one enumLabels table against the property's enum values. Shared by
// the root schema labels and the per-locale overrides: a label for a value the
// enum does not declare is an error, never a warning, because it can only be a
// typo for a renamed option and would otherwise drop in silence.
function enumLabelValueProblem(value, at) {
  if (typeof value !== 'string' || value.trim() === '') return at + ' must be a non-empty string';
  // Length counts code points, matching the host's rune count; String.length
  // would count surrogate pairs twice and reject labels the host accepts.
  const length = [...value].length;
  if (length > MAX_ENUM_LABEL_LENGTH) {
    return at + ' is ' + length + ' characters; an option label must fit in ' + MAX_ENUM_LABEL_LENGTH;
  }
  return null;
}

function validateEnumLabels(labels, propertyDef, label, report) {
  if (labels === undefined) return;
  const at = label + '.enumLabels';
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) {
    report.errors.push(at + ' must be an object keyed by enum value');
    return;
  }
  if (Object.keys(labels).length === 0) {
    report.errors.push(at + ' is empty: omit it until a label is translated');
    return;
  }
  // A registry entry carries no configSchema: there is nothing to check the
  // keys against, so shape and length are all that can be judged there. The
  // package manifest always carries the schema, and there a label table on a
  // property without enum values is an error.
  if (propertyDef == null) {
    for (const key of Object.keys(labels)) {
      const problem = enumLabelValueProblem(labels[key], at + '.' + key);
      if (problem) report.errors.push(problem);
    }
    return;
  }
  const values = Array.isArray(propertyDef.enum) ? propertyDef.enum.map(String) : null;
  if (!values) {
    report.errors.push(at + ' requires the property to declare enum values');
    return;
  }
  for (const key of Object.keys(labels)) {
    if (values.indexOf(key) < 0) {
      report.errors.push(at + '.' + key + ' is not one of the property enum values (' + values.join(', ') + ')');
    }
    const problem = enumLabelValueProblem(labels[key], at + '.' + key);
    if (problem) report.errors.push(problem);
  }
}

// Root schema labels, validated whether or not an i18n table exists. Kept here
// (with the locale-side check) so both layers share one implementation.
function validateSchemaEnumLabels(document, report, name) {
  if (!report) report = { errors: [], warnings: [] };
  const properties = document && document.configSchema && document.configSchema.properties;
  if (properties && typeof properties === 'object') {
    for (const property of Object.keys(properties)) {
      const def = properties[property];
      if (def && typeof def === 'object' && def.enumLabels !== undefined) {
        validateEnumLabels(def.enumLabels, def, (name || 'configSchema') + '.properties.' + property, report);
      }
    }
  }
  return report;
}
// CJK, kana and hangul: the scripts the console is likeliest to switch between, and
// the ones that end up pasted into a name out of convenience.
function hasEasternScript(text) {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0x3040 && c <= 0x30ff) return true;
    if (c >= 0x3400 && c <= 0x9fff) return true;
    if (c >= 0xac00 && c <= 0xd7af) return true;
    if (c >= 0xf900 && c <= 0xfaff) return true;
  }
  return false;
}

function primarySubtag(tag) {
  return String(tag).split('-')[0].toLowerCase();
}

function localeTagProblem(tag) {
  if (typeof tag !== 'string' || tag === '') return 'must be a non-empty locale tag';
  if (!LOCALE_TAG.test(tag)) {
    return '"' + tag + '" is not a locale tag such as zh, zh-TW or zh-Hans-CN';
  }
  // The root fields are the English text; a second copy under `en` is a fork that
  // drifts the moment one of the two is edited.
  if (primarySubtag(tag) === 'en') return '"' + tag + '" duplicates the root fields, which are the English text';
  return null;
}

// `zh-TW` reads `zh-TW`, then `zh`, then the root fields. Dropping one subtag at a
// time from the right is what keeps a region-mismatched sibling (`zh-CN` for a
// `zh-TW` reader) out of the chain: serving Simplified text to a Traditional
// interface is a visible wrong answer, while English is an honest one.
function localeChain(locale) {
  const parts = String(locale).split('-');
  const chain = [];
  while (parts.length > 0) {
    chain.push(parts.join('-'));
    parts.pop();
  }
  return chain;
}

function localizedString(block, field) {
  return typeof block[field] === 'string' && block[field] !== '' ? block[field] : null;
}

// Per field, not per block: a table that carries only a name still gets it, and the
// description falls back on its own. A whole-locale fallback would throw away the
// one translation that exists.
function pickLocalized(i18n, locale) {
  // Null-prototype maps: a property or enum value literally named __proto__
  // must become an ordinary entry, never a write onto Object.prototype.
  const out = { name: null, description: null, config: Object.create(null) };
  if (!i18n || typeof i18n !== 'object') return out;
  const chain = localeChain(locale);
  for (const field of ['name', 'description']) {
    for (const tag of chain) {
      const block = i18n[tag];
      if (!block || typeof block !== 'object') continue;
      const value = localizedString(block, field);
      if (value !== null) {
        out[field] = value;
        break;
      }
    }
  }
  for (const tag of chain) {
    const config = i18n[tag] && i18n[tag].config;
    if (!config || typeof config !== 'object') continue;
    for (const property in config) {
      const fields = config[property];
      if (!fields || typeof fields !== 'object') continue;
      if (!Object.prototype.hasOwnProperty.call(out.config, property)) out.config[property] = {};
      for (const field of CONFIG_I18N_FIELDS) {
        if (out.config[property][field] == null) {
          const value = localizedString(fields, field);
          if (value !== null) out.config[property][field] = value;
        }
      }
      if (fields.enumLabels && typeof fields.enumLabels === 'object' && !Array.isArray(fields.enumLabels)) {
        if (!Object.prototype.hasOwnProperty.call(out.config[property], 'enumLabels')) {
          out.config[property].enumLabels = Object.create(null);
        }
        const labels = out.config[property].enumLabels;
        for (const key of Object.keys(fields.enumLabels)) {
          if (!Object.prototype.hasOwnProperty.call(labels, key)) {
            const value = localizedString(fields.enumLabels, key);
            if (value !== null) labels[key] = value;
          }
        }
      }
    }
  }
  return out;
}

// The overlay a console renders: the document's own fields with every localized
// string swapped in. Returns the document untouched when nothing applies, so a
// caller never has to special-case an absent or irrelevant table.
function localize(document, locale) {
  const picked = pickLocalized(document.i18n, locale);
  if (picked.name === null && picked.description === null && Object.keys(picked.config).length === 0) {
    return document;
  }
  const out = Object.assign({}, document);
  if (picked.name !== null) out.name = picked.name;
  if (picked.description !== null) out.description = picked.description;
  const properties = out.configSchema && out.configSchema.properties;
  if (properties) {
    // Only properties with an overlay are copied; the rest keep their identity
    // (and non-object subschemas survive untouched), matching the host web.
    let merged = null;
    for (const name of Object.keys(picked.config)) {
      const overlay = picked.config[name];
      const def = properties[name];
      if (!def || typeof def !== 'object') continue;
      if (!merged) merged = Object.assign({}, properties);
      const copy = Object.assign({}, def);
      for (const field of CONFIG_I18N_FIELDS) {
        if (overlay[field] != null) copy[field] = overlay[field];
      }
      if (overlay.enumLabels) {
        const labels = Object.create(null);
        if (def.enumLabels && typeof def.enumLabels === 'object') Object.assign(labels, def.enumLabels);
        for (const key of Object.keys(overlay.enumLabels)) labels[key] = overlay.enumLabels[key];
        copy.enumLabels = labels;
      }
      merged[name] = copy;
    }
    if (merged) {
      const schema = Object.assign({}, out.configSchema);
      schema.properties = merged;
      out.configSchema = schema;
    }
  }
  return out;
}

// Structural rules, reported the way validate.js reports them. `document` is
// whatever carries the English root fields: a manifest.json for a package, a
// registry.json entry for a community plugin.
// Conditional visibility/required references (`x-show-when` /
// `x-required-when`, each a single-key {sibling: value} object): the sibling
// must be a declared property, and when it declares enum values the required
// value must be one of them — otherwise the condition can never (or always)
// hold and the field is silently dead.
function validateConditionalFields(document, report, name) {
  const properties = document && document.configSchema && document.configSchema.properties;
  if (!properties || typeof properties !== 'object') return report;
  for (const property of Object.keys(properties)) {
    const def = properties[property];
    if (!def || typeof def !== 'object') continue;
    for (const keyword of ['x-show-when', 'x-required-when']) {
      const raw = def[keyword];
      if (raw === undefined) continue;
      const at = name + '.properties.' + property + '.' + keyword;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1) {
        report.errors.push(at + ' must be a single-key {sibling: value} object');
        continue;
      }
      const key = Object.keys(raw)[0];
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        report.errors.push(at + ' references unknown property "' + key + '"');
        continue;
      }
      if (typeof raw[key] !== 'string') {
        report.errors.push(at + ' value must be a string');
        continue;
      }
      const sibling = properties[key];
      if (sibling && Array.isArray(sibling.enum) && sibling.enum.map(String).indexOf(raw[key]) < 0) {
        report.errors.push(at + ' value "' + raw[key] + '" is not one of ' + key + ' enum values (' + sibling.enum.map(String).join(', ') + ')');
      }
    }
  }
  return report;
}

function validateI18n(i18n, document, label) {
  const report = { errors: [], warnings: [] };
  const name = label || 'i18n';
  // Root labels are schema data, not table data: judge them even when the
  // plugin carries no i18n table at all.
  const schemaName = name === 'i18n' ? 'configSchema' : name.replace(/\.i18n$/, '') + '.configSchema';
  validateSchemaEnumLabels(document, report, schemaName);
  validateConditionalFields(document, report, schemaName);
  if (i18n === undefined || i18n === null) return report;
  if (typeof i18n !== 'object' || Array.isArray(i18n)) {
    report.errors.push(name + ' must be an object keyed by locale tag');
    return report;
  }

  const locales = Object.keys(i18n);
  if (locales.length === 0) {
    report.errors.push(name + ' is empty: omit the field until there is a locale to declare');
  }
  // A name holding two languages in one string is the workaround this table replaces:
  // the console cannot choose which half of it to show.
  for (const field of ['name', 'description']) {
    if (document && typeof document[field] === 'string' && hasEasternScript(document[field])) {
      report.warnings.push(name + ' cannot help a reader while the English ' + field + ' carries translated text: move it into <locale>.' + field);
    }
  }
  if (locales.length > MAX_LOCALES) {
    report.errors.push(name + ' must not list more than ' + MAX_LOCALES + ' locales (got ' + locales.length + ')');
  }
  const properties = document && document.configSchema && document.configSchema.properties;
  for (const locale of locales) {
    const problem = localeTagProblem(locale);
    if (problem) report.errors.push(name + ' ' + problem);

    const block = i18n[locale];
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      report.errors.push(name + '.' + locale + ' must be an object');
      continue;
    }
    for (const field of Object.keys(block)) {
      if (I18N_FIELDS.indexOf(field) < 0) {
        report.errors.push(name + '.' + locale + ' must only contain ' + I18N_FIELDS.join(', ') + ' (got "' + field + '")');
      }
    }
    if (Object.keys(block).length === 0) {
      report.errors.push(name + '.' + locale + ' is empty: a locale has to translate at least one field');
    }
    if (block.config !== undefined && document && document.kind === 'theme') {
      report.errors.push(name + '.' + locale + '.config is not allowed for a theme, which has no configSchema');
    }

    for (const field of ['name', 'description']) {
      if (block[field] === undefined) continue;
      if (typeof block[field] !== 'string' || block[field] === '') {
        report.errors.push(name + '.' + locale + '.' + field + ' must be a non-empty string');
        continue;
      }
      if (block[field].length > MAX_TEXT_LENGTH) {
        report.warnings.push(
          name + '.' + locale + '.' + field + ' is ' + block[field].length + ' characters; the console shows it in one or two lines'
        );
      }
      if (document && block[field] === document[field]) {
        report.warnings.push(name + '.' + locale + '.' + field + ' is identical to the English root field');
      }
    }

    if (block.config === undefined) continue;
    if (typeof block.config !== 'object' || Array.isArray(block.config)) {
      report.errors.push(name + '.' + locale + '.config must be an object keyed by configSchema property');
      continue;
    }
    for (const property of Object.keys(block.config)) {
      // A renamed config field otherwise drops its translation in silence, which is
      // the one failure mode of this table an author cannot see in the UI.
      if (properties && !Object.prototype.hasOwnProperty.call(properties, property)) {
        report.errors.push(name + '.' + locale + '.config.' + property + ' is not a property of configSchema');
      }
      const fields = block.config[property];
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
        report.errors.push(name + '.' + locale + '.config.' + property + ' must be an object');
        continue;
      }
      for (const key of Object.keys(fields)) {
        if (key !== 'enumLabels' && CONFIG_I18N_FIELDS.indexOf(key) < 0) {
          report.errors.push(
            name + '.' + locale + '.config.' + property + ' must only contain ' + CONFIG_I18N_FIELDS.join(', ') + ' (got "' + key + '")'
          );
        }
      }
      for (const key of CONFIG_I18N_FIELDS) {
        if (fields[key] === undefined) continue;
        if (typeof fields[key] !== 'string' || fields[key] === '') {
          report.errors.push(name + '.' + locale + '.config.' + property + '.' + key + ' must be a non-empty string');
          continue;
        }
        if (fields[key].length > MAX_TEXT_LENGTH) {
          report.warnings.push(name + '.' + locale + '.config.' + property + '.' + key + ' is longer than ' + MAX_TEXT_LENGTH + ' characters');
        }
        const english = properties && properties[property] && properties[property][key];
        if (english === fields[key]) {
          report.warnings.push(name + '.' + locale + '.config.' + property + '.' + key + ' is identical to the English schema');
        }
      }
      if (fields.enumLabels !== undefined) {
        validateEnumLabels(
          fields.enumLabels,
          properties && properties[property],
          name + '.' + locale + '.config.' + property,
          report
        );
      }
      if (fields.enumLabels && typeof fields.enumLabels === 'object' && !Array.isArray(fields.enumLabels) && properties) {
        const rootLabels = properties[property] && properties[property].enumLabels;
        if (rootLabels) {
          for (const key of Object.keys(fields.enumLabels)) {
            if (fields.enumLabels[key] === rootLabels[key]) {
              report.warnings.push(name + '.' + locale + '.config.' + property + '.enumLabels.' + key + ' is identical to the English schema');
            }
          }
        }
      }
      if (Object.keys(fields).length === 0) {
        report.errors.push(name + '.' + locale + '.config.' + property + ' is empty');
      }
    }
  }
  return report;
}

// The registry and the package have to agree: the market page and the installed
// plugin card read different copies of the same table, and a reader that sees two
// names for one plugin has no way to tell which is stale.
function i18nEqual(a, b) {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function normalize(table) {
  if (!table || typeof table !== 'object') return null;
  const out = {};
  for (const locale of Object.keys(table).sort()) {
    const block = table[locale] || {};
    const entry = {};
    for (const field of ['description', 'name']) {
      if (block[field] !== undefined) entry[field] = block[field];
    }
    if (block.config !== undefined && block.config && typeof block.config === 'object') {
      const config = {};
      for (const property of Object.keys(block.config).sort()) {
        const fields = block.config[property] && typeof block.config[property] === 'object' ? block.config[property] : {};
        const value = {};
        for (const key of ['description', 'title']) {
          if (fields[key] !== undefined) value[key] = fields[key];
        }
        if (fields.enumLabels !== undefined && fields.enumLabels && typeof fields.enumLabels === 'object') {
          const labels = Object.create(null);
          for (const key of Object.keys(fields.enumLabels).sort()) labels[key] = fields.enumLabels[key];
          value.enumLabels = labels;
        }
        config[property] = value;
      }
      entry.config = config;
    }
    out[locale] = entry;
  }
  return out;
}

module.exports = {
  MAX_LOCALES,
  MAX_TEXT_LENGTH,
  MAX_ENUM_LABEL_LENGTH,
  validateEnumLabels,
  validateSchemaEnumLabels,
  validateConditionalFields,
  I18N_FIELDS,
  CONFIG_I18N_FIELDS,
  hasEasternScript,
  localeTagProblem,
  localeChain,
  pickLocalized,
  localize,
  validateI18n,
  i18nEqual,
};
