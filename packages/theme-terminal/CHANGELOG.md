# Changelog

All notable changes to this plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- A square package icon (`icon.svg`): a green prompt chevron and cursor on black, in this theme's own palette. The `logo.svg` header wordmark is a separate file and is untouched. An installed console shows it once the host unpacks a root `icon.*`.

## [1.1.1] - 2026-12-09

### Fixed

- The bundled status page template now renders against the current host data model (grouped monitors, theme URL, page timezone) instead of answering 500 on hosts that serve pages by slug.

## [1.1.0] - 2026-12-08

### Added

- Localized (Simplified Chinese) name and description via the optional `i18n` table. English remains the source of truth.

## [1.0.0] - 2026-12-08

### Added

- Initial release: a green-on-black terminal look for the public status page, with a matching template override.
