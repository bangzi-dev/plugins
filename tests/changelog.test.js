'use strict';

const { test, expect, describe } = require('bun:test');

const {
  checkChangelog,
  parseChangelog,
  versionChangeErrors,
} = require('../scripts/check-changelog');

describe('CHANGELOG.md', () => {
  test('every package ships a changelog that documents its current version', () => {
    const { errors } = checkChangelog();
    expect(errors).toEqual([]);
  });

  test('a missing [Unreleased] section is reported', () => {
    const { errors } = parseChangelog('## [1.0.0] - 2026-01-01\n\n- Initial.\n', '1.0.0', 'x.md');
    expect(errors.join('\n')).toContain('[Unreleased]');
  });

  test('a version with no release section is reported', () => {
    const content = '# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n- Initial.\n';
    const { errors } = parseChangelog(content, '1.1.0', 'x.md');
    expect(errors.join('\n')).toContain('no release section for the current version 1.1.0');
  });

  test('a release section without a date is reported', () => {
    const content = '# Changelog\n\n## [Unreleased]\n\n## [1.0.0]\n\n- Initial.\n';
    const { errors } = parseChangelog(content, '1.0.0', 'x.md');
    expect(errors.join('\n')).toContain('YYYY-MM-DD');
  });

  test('release sections out of order are reported', () => {
    const content =
      '# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n- Initial.\n\n## [1.1.0] - 2026-02-01\n\n- Later.\n';
    const { errors } = parseChangelog(content, '1.1.0', 'x.md');
    expect(errors.join('\n')).toContain('newest first');
  });

  test('an empty release section is reported', () => {
    const content = '# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n## [0.9.0] - 2025-01-01\n\n- Older.\n';
    const { errors } = parseChangelog(content, '1.0.0', 'x.md');
    expect(errors.join('\n')).toContain('is empty');
  });

  test('a version bump without a changelog change fails the diff gate', () => {
    const errors = versionChangeErrors(
      ['packages/notifier-bark/package.json', 'packages/notifier-bark/manifest.json'],
      [{ id: 'notifier-bark', from: '1.1.0', to: '1.2.0' }]
    );
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain('packages/notifier-bark/CHANGELOG.md was not updated');
  });

  test('a version bump with a changelog change passes the diff gate', () => {
    const errors = versionChangeErrors(
      ['packages/notifier-bark/package.json', 'packages/notifier-bark/CHANGELOG.md'],
      [{ id: 'notifier-bark', from: '1.1.0', to: '1.2.0' }]
    );
    expect(errors).toEqual([]);
  });

  test('an unchanged version needs no changelog change', () => {
    const errors = versionChangeErrors(
      ['packages/notifier-bark/plugin.ts'],
      [{ id: 'notifier-bark', from: '1.1.0', to: '1.1.0' }]
    );
    expect(errors).toEqual([]);
  });
});
