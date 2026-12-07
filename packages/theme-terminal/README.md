# Terminal Theme

A green-on-black terminal look for the Bangzi public status page. It is an
asset-only package: no JavaScript, no entry file, no configuration and no
network permissions — the host only copies the assets and applies them when it
renders the status page.

## Contents

| File | Purpose |
|---|---|
| `theme.css` | The whole look, driven by `--bangzi-*` custom properties |
| `logo.svg` | Optional logo shown in the status page header |
| `templates/status.html` | Optional status page template override |

## Class names the stylesheet hooks into

The stylesheet targets the class names the built-in status page already emits:

`bangzi-status`, `status-header`, `status-updated`, `monitor`, `monitor-name`,
`monitor-status` (with `up` / `down` / `degraded`), `uptime-bar`,
`uptime-bar-segment`, `monitor-uptime`, `incident`, `incident-title`, `footer`,
`status-logo`.

## Template override

`templates/status.html` replaces the built-in status page template. The data
available to it is documented at the top of the file. A theme that ships no
template keeps the host's default markup and only restyles it.

## Installing

Install it from the Bangzi plugin marketplace like any other package and enable
it in **Settings → Status page**. No restart is needed.
