# Changelog

All notable changes to this plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.1] - 2026-12-11

### Added

- A package icon (`icon.svg`), the Resend mark padded to the square frame the other package icons use. An installed console shows it once the host unpacks a root `icon.*`.

## [1.1.0] - 2026-12-08

### Added

- Localized (Simplified Chinese) name, description and configuration field labels via the optional `i18n` table. English remains the source of truth.

## [1.0.0] - 2026-12-08

### Added

- Initial release under the Resend name (developed as `email` before its first publish): send uptime alerts by email through the Resend API instead of raw SMTP. Transport failures are reported in this plugin's own words, without leaking the API key or the host's internal stack.

### Removed

- The pre-release `email` identity: the package, plugin id and failure prefixes are now `resend`. Configuration fields are unchanged, so existing settings carry over.
