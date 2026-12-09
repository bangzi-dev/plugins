# Paper Theme

A light, editorial status page theme: warm paper background, serif type, thin
double rules and soft shadows. It is an asset-only package — no JavaScript, no
entry file, no configuration and no network permissions.

## Contents

| File | Purpose |
|---|---|
| `theme.css` | The whole look, driven by `--bangzi-*` custom properties |
| `icon.svg` | Square icon shown in the market and the plugin console |
| `logo.svg` | Optional logo shown in the status page header |

This theme ships **no** template override, so the host keeps its default
status page markup and only restyles it.

## Screenshots

![The theme on a desktop status page](screenshot.webp)

<img src="screenshot-mobile.webp" alt="The theme on a phone" width="320">

## Class names the stylesheet hooks into

`bangzi-status`, `status-header`, `status-description`, `status-updated`,
`monitor`, `monitor-name`, `monitor-status` (with `up` / `down` / `degraded`),
`uptime-bar`, `uptime-bar-segment`, `monitor-uptime`, `incident`,
`incident-title`, `incident-time`, `footer`, `status-logo`.

## Installing

Install it from the Bangzi plugin marketplace, then pick it on a status page
in **Status pages → edit → Appearance → Theme**. No restart is needed.
