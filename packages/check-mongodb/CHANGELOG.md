# Changelog

All notable changes to this plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The package icon moved from `logo.svg` to the root `icon.svg` that every package now uses. The artwork and what a console shows are unchanged.

## [1.2.0] - 2026-12-08

### Added

- Localized (Simplified Chinese) name and description via the optional `i18n` table. English remains the source of truth.

## [1.1.3] - 2026-12-08

### Fixed

- Connection and I/O failures are now reported with the address they failed on, without the host's internal stack frames.

## [1.1.2] - 2026-12-08

### Fixed

- A server that answers without authentication is now reported as up but unauthenticated when no username is configured, instead of looking like a signed-in check.

## [1.1.1] - 2026-12-08

### Fixed

- SCRAM-SHA-256 authentication: the server signature is now verified against the frame that actually carries it, so a correct password no longer reports a signature mismatch.

## [1.1.0] - 2026-12-08

### Changed

- Moved onto the shared plugin runtime; connection handling, buffering and encoding now come from `@bangzi-dev/plugin-runtime` instead of hand-rolled copies. The SCRAM nonce is drawn from the host, which requires host API `^1.1.0`.

## [1.0.0] - 2026-12-08

### Added

- Initial release: check a MongoDB server over OP_MSG — `hello` handshake, optional SCRAM-SHA-256 authentication and a `ping` command, with an optional assertion on the reply.
