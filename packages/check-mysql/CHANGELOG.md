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

- Complete `caching_sha2_password` authentication: the password is sent cleartext over TLS, or masked with the server RSA key (OAEP/SHA-1) on a plaintext connection. A cold auth cache no longer passes on the greeting alone.

### Changed

- TLS is now negotiated in-band during the handshake rather than at dial time. The `tls` boolean is replaced by `tlsMode` (`off`, `required`, `verify-ca`, `verify-full`) together with `tlsRootCert` and `tlsServerName`; `verify-full` against a stock self-signed certificate still needs the peer certificate as an anchor.

## [1.1.0] - 2026-12-08

### Changed

- Moved onto the shared plugin runtime; connection handling, buffering and encoding now come from `@bangzi-dev/plugin-runtime` instead of hand-rolled copies.

## [1.0.0] - 2026-12-08

### Added

- Initial release: check a MySQL or MariaDB server over the native protocol — authenticate, run a query and optionally assert on the result.
