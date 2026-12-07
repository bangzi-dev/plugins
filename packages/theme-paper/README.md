# Paper Theme

A light, editorial status page theme: warm paper background, serif type, thin
double rules and soft shadows. It is an asset-only package — no JavaScript, no
entry file, no configuration and no network permissions.

## Contents

| File | Purpose |
|---|---|
| `theme.css` | The whole look, driven by `--bangzi-*` custom properties |
| `logo.svg` | Optional logo shown in the status page header |

This theme ships **no** template override, so the host keeps its default
status page markup and only restyles it.

## Class names the stylesheet hooks into

`bangzi-status`, `status-header`, `status-description`, `status-updated`,
`monitor`, `monitor-name`, `monitor-status` (with `up` / `down` / `degraded`),
`uptime-bar`, `uptime-bar-segment`, `monitor-uptime`, `incident`,
`incident-title`, `incident-time`, `footer`, `status-logo`.

## Installing

Install it from the Bangzi plugin marketplace and enable it in
**Settings → Status page**. No restart is needed.
