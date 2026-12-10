# Changelog

## [Unreleased]

## [1.0.2] - 2026-12-11

### Added
- SMTP notifier using an administrator-configured endpoint-scoped TCP permission.
- AUTH LOGIN fallback when AUTH PLAIN is not advertised, and a HELO fallback when EHLO is refused.
- Field examples shown as placeholders in the channel form (host, port, sender, recipients, username).

### Fixed
- Mail headers and body can no longer be injected through monitor fields (line breaks in the subject are collapsed, body line endings are normalized before dot-stuffing).
- Non-ASCII subjects are RFC 2047 encoded instead of being sent as raw UTF-8 headers.

### Changed
- SMTP reply extensions are parsed line by line (recognizing the legacy `AUTH=PLAIN` advertisement form), and long subjects are encoded in byte-sized chunks. Behavior against previously working servers is unchanged.

## [1.0.1] - 2026-12-11

### Added

- First release published through GitHub Actions trusted publishing, validating the trusted publisher configured after the manual bootstrap publish of 1.0.0.

## [1.0.0] - 2026-12-10

### Added
- Initial SMTP notifier release.
