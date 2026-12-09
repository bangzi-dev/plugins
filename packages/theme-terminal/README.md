# Terminal Theme

A green-on-black terminal look for the Bangzi public status page. It is an
asset-only package: no JavaScript, no entry file, no configuration and no
network permissions — the host only copies the assets and applies them when it
renders the status page.

## Contents

| File | Purpose |
|---|---|
| `theme.css` | The whole look, driven by `--bangzi-*` custom properties |
| `icon.svg` | Square icon shown in the market and the plugin console |
| `logo.svg` | Optional logo shown in the status page header |
| `templates/status.html` | Optional status page template override |

## Screenshots

![The theme on a desktop status page](screenshot.webp)

<img src="screenshot-mobile.webp" alt="The theme on a phone" width="320">

## Class names the stylesheet hooks into

The stylesheet targets the class names the built-in status page already emits:

`bangzi-status`, `status-header`, `status-updated`, `monitor`, `monitor-name`,
`monitor-status` (with `up` / `down` / `degraded`), `uptime-bar`,
`uptime-bar-segment`, `monitor-uptime`, `incident`, `incident-title`, `footer`,
`status-logo`.

## Template override

`templates/status.html` replaces the built-in status page template, so this
theme also styles the banner, announcements, maintenance, groups, tags and
history the host renders. The data available to it is documented at the top of
the file. A theme that ships no template keeps the host's default markup and
only restyles it.

## Installing

Install it from the Bangzi plugin marketplace, then pick it on a status page
in **Status pages → edit → Appearance → Theme**. No restart is needed.
