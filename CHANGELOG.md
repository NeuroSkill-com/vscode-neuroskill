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
- **Chat sessions**: every chat is kept per workspace and comes back as it was (after a reload or restart, with its tool results and code); **History** (the clock in the chat's header, or *NeuroSkill: Chat History*) lists them by day — switch, rename, delete, or start a new one. ＋ keeps the current chat instead of throwing it away.
- **Branching**: under each question, ✎ edits it and sends again; under each answer, ↻ retries it and ⑂ branches from there — each in a new session, the original left as it was; a branch shows which chat it came from (click to go back).
- **Context compression**: the chat fits the model's context by itself (the app now reports it, `n_ctx`): old tool results are shortened first, then the oldest turns become one summary — your own words kept verbatim, plus the model's notes — shown as a divider you can expand. A meter in the header shows how full the context is; click it (or *NeuroSkill: Compact Chat*) to summarize now.
- **"Explain this" means this**: a short selection (or just the cursor) goes with the function around it (the editor's outline; else the lines near it), and the model is told the attached code is what "this" means — so it answers instead of searching for the file, and calls tools instead of describing steps. Placeholder paths (`<path_to_file>`) are turned away with advice; tool errors read once, with workspace paths ("no file src/totp.rs — find real paths with…"), not "Error: Error: ENOENT …/Users/…".
- **File links that go somewhere**: after an answer, each file it names is looked up — as written, else by name in the workspace — and links to the real file; names of files that are not there are plain text, not dead links, and a missing file no longer pops up a notification.
- **Syntax highlighting in the chat**: code in answers and the files tools read are coloured like VS Code's Dark+ / Light+ (and high contrast) — keywords, control flow, types, functions, macros, attributes, lifetimes, constants, strings, numbers, comments; JSON / YAML / TOML keys and sections, shell variables, HTML tags and attributes, diffs — for Rust, TypeScript/JavaScript, Python, Go, C-family, shell, SQL, data files, CSS and markup, the language guessed when a block names none. No library added.
- **Context as Copilot attaches it**: above the box, the editor's file or selection as a dashed chip (click to leave it out), then **+ Add context** — files from the workspace (pick several), open editors, the selection pinned, the file's problems — each a chip with its icon, name and lines, the path on hover, × to remove; files go to the model with their text (12k characters each, 30k in all). A sent message shows what went with it, each chip opening the file at its line. A lock by the model's name says inference is local (on hover: nothing is sent to a server).
- **Its own model**: the chat uses the NeuroSkill app's model for code — Qwen2.5-Coder 7B by default, beside the model the app's Ask uses (or the same, if set so in the app) — and shows its status; `neuroskill.chat.model` names another from the app's catalog.
- **Small talk stays small**: a greeting or a thanks goes without the editor's context, and the context that does go along is marked as for reference only — "hey" used to get a review of the open file. With a bigger model in the app (Qwen2.5-Coder 7B: 13–21 tokens/s on Metal once loaded), the chat's code answers and tool use hold up.
- **Edits as Copilot makes them**: the chat's changes go straight into the editor (unsaved, undoable) — added lines tinted, removed ones noted with their old text on hover — and each is kept or undone with the CodeLens on it, a file at a time from its top, or all at once from the bar above the chat's box (also *NeuroSkill: Keep / Undo All Changes*). A file the chat created goes away on Undo; a file is saved once everything in it is settled. `neuroskill.chat.edits: "ask"` keeps the old approve-first flow.
- **Code suggestions learn the file you are in**: its own names first, then the workspace's — on held-out code in this repo, a suggestion at 48% of positions (was 35%), 87% of them right (was 77%).
- **Fuller markdown in chat replies**: headings, nested, numbered and task lists, quotes, tables (with alignment), rules, strikethrough, web links (open in the browser) and file links (open at the line), and code blocks with their language and light syntax colours. Rendered — and escaped — in the extension, so it is tested.
- **Inline completions from your own code**: ghost text as you type, first from an index of this workspace's code (built by the NeuroSkill app in a few seconds, kept current as you save; instant, no model, nothing to download — on held-out code in this repo it suggests at a third of positions, ~77% of them right), then a tiny code model if one is installed, then — turned on with `neuroskill.completions.model` — Qwen2.5-Coder 0.5B with fill-in-the-middle (a 0.4 GB download the first time; the rest of the line, or a few lines on an empty one).
- **The chat follows the editor**: the open file, or the selection, rides along with each question as a chip above the box (click it to leave it out). Code blocks in replies have **Copy** and **Insert** (at the cursor, or over the selection); file paths in replies open the file at that line. The editor's context menu has a **NeuroSkill** submenu — Ask about this (Ctrl+Cmd+I / Ctrl+Alt+I), Explain, Fix, Write tests, Add docs — and errors get **Fix with NeuroSkill** in the light bulb.
- **Ask → answer**: sending a message needs nothing else. If the NeuroSkill model is not loaded, the app loads it, and downloads it first if it is not on disk; the chat shows each step with a progress bar, the time left of a download, and how long the last load took.
- **Chat, on the right** (the secondary side bar, where Copilot Chat sits): the NeuroSkill app's local model (Qwen by default) answers questions about the workspace and makes changes with tools — `read_file`, `list_files`, `search_text`, `get_editor`, `edit_file`, `write_file`, `run_command`, plus `brain_state` and `file_focus` from NeuroSkill. Edits open in a diff and, like commands, run only once allowed. Your own instructions, the number of tool rounds, reply length and temperature are settings (`neuroskill.chat.*`). "NeuroSkill: Ask About Selection" is in the editor's context menu.
- Sidebar actions: Pause/Resume, Take a break, Flow shield, Today's report, Best time and Am I stuck? as buttons (they were in the command palette only).
- The sidebar says where the score comes from: EEG with the editor (device and signal quality) or the editor alone.
- Answers to Brain status, Today's report, Am I stuck? and Best time to code appear at the top of the sidebar until closed, instead of notifications that disappear.
- Empty Deep work and Streak cards say what counts; the focus timeline states the latest value in words (high / medium / low) and its time range.
- Accessibility: the focus ring, cards, timeline and actions are labelled for screen readers; keyboard focus is visible.
- An end-to-end test against a running NeuroSkill daemon: an edit made in VS Code must reach the daemon, every endpoint the extension calls must answer, and the commands must run. Opt-in with `NEUROSKILL_E2E_PORT` (see the README).

### Changed
- The sidebar keeps its open sections, scroll position and focus: it is built once and updated in place (it was rebuilt every 10 seconds).
- The sidebar has a content security policy; text from the app is escaped.
- The research-use notice shrinks to one line once acknowledged.
- The status bar says why it is not connected ("not running" or "token refused").
- The flow-recipe and AI-insight lines and the Brain status answer are translated (they were English in every language).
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
