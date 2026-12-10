# Changelog

## [Unreleased]

### Added
- SMTP notifier using an administrator-configured endpoint-scoped TCP permission.
- AUTH LOGIN fallback when AUTH PLAIN is not advertised, and a HELO fallback when EHLO is refused.

### Fixed
- Mail headers and body can no longer be injected through monitor fields (line breaks in the subject are collapsed, body line endings are normalized before dot-stuffing).
- Non-ASCII subjects are RFC 2047 encoded instead of being sent as raw UTF-8 headers.

## [1.0.0] - 2026-12-10

### Added
- Initial SMTP notifier release.
