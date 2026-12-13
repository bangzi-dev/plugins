# Changelog

All notable changes to this plugin are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this plugin adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.2.0] - 2026-12-13

### Added

- A Mentioning mode, following Uptime Kuma's DingDing notification: nobody, @everyone, an explicit mobile list, or an explicit DingTalk user-id list. Mobile numbers are validated as mainland numbers and the mentioned targets are also spelled out in the message body. Configs saved before this field existed keep mentioning the previously configured mobile numbers.

## [1.1.1] - 2026-12-11

### Changed

- The package icon moved from `logo.svg` to the root `icon.svg` that every package now uses. The artwork and what a console shows are unchanged.

## [1.1.0] - 2026-12-08

### Added

- Localized (Simplified Chinese) name, description and configuration field labels via the optional `i18n` table. English remains the source of truth.

## [1.0.2] - 2026-12-08

### Changed

- No user-facing changes. This release exists to verify npm trusted (OIDC) publishing for the package.

## [1.0.1] - 2026-12-08

### Fixed

- Transport failures are now reported in this plugin's own words, naming the host it could not reach instead of leaking the credential-bearing URL or the host's internal stack.

## [1.0.0] - 2026-12-08

### Added

- Initial release: push uptime alerts to a DingTalk group robot, supporting both signing mode and custom-keyword mode, with optional mobile mentions.
