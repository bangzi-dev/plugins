# Changelog

All notable changes to this plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The package icon moved from `logo.svg` to the root `icon.svg` that every package now uses. The artwork and what a console shows are unchanged.

## [1.3.0] - 2026-12-08

### Added

- Localized (Simplified Chinese) name and description via the optional `i18n` table. English remains the source of truth.

## [1.2.1] - 2026-12-08

### Fixed

- Connection and I/O failures are now reported with the address they failed on, without the host's internal stack frames.

## [1.2.0] - 2026-12-08

### Added

- In-band TLS: the plugin now sends the SSLRequest itself and asks the host to take the socket over, so `sslMode` works against servers that negotiate TLS in the startup phase.

### Fixed

- Row-description and data-row field counts are now read big-endian, as the protocol specifies (multi-column results previously desynchronized).
- The CA option no longer refers to an unqualified helper that only existed on the runtime object, so SSL verification with a custom CA works again.

## [1.1.0] - 2026-12-08

### Changed

- MD5 digests and SCRAM nonces now come from the host instead of hand-rolled implementations, which requires host API `^1.1.0`.

## [1.0.0] - 2026-12-08

### Added

- Initial release: check a PostgreSQL server over the native protocol — startup, cleartext/MD5/SCRAM-SHA-256 authentication, a simple query and an optional assertion on the result.
