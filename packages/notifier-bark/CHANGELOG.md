# Changelog

All notable changes to this plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.1] - 2026-12-11

### Added

- A package icon (`icon.png`), the Bark app icon taken from the official app repository under its MIT license. An installed console shows it once the host unpacks a root `icon.*`.

## [1.1.0] - 2026-12-08

### Added

- Localized (Simplified Chinese) name, description and configuration field labels via the optional `i18n` table. English remains the source of truth.

## [1.0.1] - 2026-12-08

### Fixed

- Transport failures are now reported in this plugin's own words, naming the host it could not reach instead of leaking the credential-bearing URL or the host's internal stack.

## [1.0.0] - 2026-12-08

### Added

- Initial release: push uptime alerts to the Bark iOS app through the official server or a self-hosted one, with an optional notification group.
