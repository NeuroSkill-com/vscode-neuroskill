# Changelog

All notable changes to the NeuroSkill VS Code extension are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- A refused token no longer looks connected: on a 401 the extension re-reads the app's token (the app writes a new one when it starts) and retries; if the app still refuses it, the status bar says so and the events are kept and sent once it accepts one (they were dropped). Requests from the sidebar and commands retry the same way. A network failure keeps the events too (the newest 5,000).
- The token is found where the app writes it, including under `SKILL_DAEMON_CONFIG_ROOT`.
- The extension activates again: recording its first event recursed until the stack overflowed (`EventCollector.push` called itself instead of queueing), so activation failed and nothing reached the daemon.
- `npm test` runs on current VS Code: `@vscode/test-electron` 3.1 finds the renamed macOS executable (`Code`, was `Electron`). CI uses Node 22, which it needs.
- `npm run screenshots` works in this repo: it no longer assumes the old monorepo layout, and `@playwright/test` is a declared dev dependency.
- README: how to run the daemon for local development (the NeuroSkill app's daemon listens on 18444).

### Added
- An end-to-end test against a running NeuroSkill daemon: an edit made in VS Code must reach the daemon, every endpoint the extension calls must answer, and the commands must run. Opt-in with `NEUROSKILL_E2E_PORT` (see the README).

### Changed
- Speaks of the NeuroSkill app, not a daemon: the app runs its server inside it. The command is "Reconnect to the App", in every language.
- Talks to the app on port 18444 (or `neuroskill.daemonPort`) without probing; the old dev-daemon port 18445 is gone.
- TypeScript 6 (`tsconfig.json` lists the `@types` packages explicitly); `serialize-javascript` pinned to a patched version via `overrides`.

## [0.0.6] — 2026-04-28

### Changed
- README images use absolute GitHub URLs so they render on the Marketplace and Open VSX.

## [0.0.2]–[0.0.5] — 2026-04-28

### Changed
- Release packaging only: the Marketplace build uses `package:marketplace` and the local README is kept out of the `.vsix`. No extension changes.

## [0.0.1] — 2026-04-28

Initial public release.

### Added
- Sidebar webview with live focus score, in-flow timer, energy / mode / deep-work / streak cards, focus heatmap, flow recipe, focus-scored recent commits, and 7-day AI insights.
- Two status-bar indicators: live brain state (left) and daemon connection (right).
- Command palette: Show Brain Status, Today's Brain Report, Am I Stuck?, Best Time to Code, Show Files Needing Review, Toggle Flow Shield, Take a Break, Pause / Resume Tracking, Reconnect to Daemon, Show Output.
- Auto-discovery of the NeuroSkill daemon on `127.0.0.1:18444` (production) and `18445` (dev). Auth token read from the user config dir.
- AI activity attribution for GitHub Copilot, Codeium, Continue, and Cody, plus inline-chat acceptance events.
- Privacy guarantees: file content and clipboard content are never read or transmitted; only metadata leaves VS Code, and only to localhost.
- Configurable feature toggles for Flow Shield, Break Coach, Struggle Bridge, Flow Triggers, Focus Commits, Task Router, EEG Heatmap, CodeLens annotations, and notification verbosity.
- Localised UI in 9 languages: English, German, Spanish, French, Japanese, Korean, Hebrew, Ukrainian, and Chinese (Simplified).
- Research-use disclaimer rendered in the sidebar and README, mirroring the main NeuroSkill app.

### Notes
- Requires the [NeuroSkill app](https://neuroskill.com) running locally for the daemon.
- This is a research tool and **not** a medical device. See the disclaimer in the README.
