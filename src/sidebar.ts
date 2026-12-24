import * as vscode from "vscode";
import { DaemonClient } from "./daemon-client";
import { getConfig } from "./config";
import type { AIActivityTracker } from "./ai-tracker";
import { tr } from "./l10n";
import type { PauseState } from "./pause-state";

/** What the app reports about the recording (GET /status). */
interface AppStatus {
  state?: string;
  device_name?: string | null;
  target_display_name?: string | null;
  channel_quality?: string[];
}

/** One file over a period (POST /brain/file-stats). */
export interface FileStats {
  file_path: string;
  language: string;
  sessions: number;
  total_secs: number;
  first_seen: number | null;
  last_seen: number | null;
  lines_added: number;
  lines_removed: number;
  undos: number;
  avg_focus: number | null;
  avg_mood: number | null;
  focus_samples: number;
  overall_focus: number | null;
  by_day: { day_start: number; secs: number; sessions: number; avg_focus: number | null }[];
  ai_shown: number;
  ai_accepted: number;
  ai_rejected: number;
}

/** What the per-file sections cover. */
export const FILE_WINDOW_DAYS = 7;

/** "1 h 05 min" or "12 min". */
export function formatDuration(secs: number): string {
  const mins = Math.round(secs / 60);
  return mins >= 60
    ? tr("sidebar.duration.hm", Math.floor(mins / 60), String(mins % 60).padStart(2, "0"))
    : tr("sidebar.duration.m", mins);
}

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** A command's answer, shown at the top of the sidebar until closed. */
interface SidebarResult {
  title: string;
  lines: string[];
  warning?: boolean;
}

/** Commands the sidebar's buttons may run. */
const SIDEBAR_COMMANDS = new Set([
  "neuroskill.togglePause",
  "neuroskill.takeBreak",
  "neuroskill.toggleFlowShield",
  "neuroskill.reconnect",
  "neuroskill.showReport",
  "neuroskill.bestTimeToCode",
  "neuroskill.amIStuck",
  "neuroskill.analyzeFile",
]);

const DISCLAIMER_ACK = "neuroskill.disclaimerAcknowledged";

/** Worst to best, as the app names a channel's signal. */
const QUALITY_ORDER = ["no_signal", "poor", "fair", "good", "excellent"];

const escapeHtml = (s: unknown): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ── Daemon response types ────────────────────────────────────────────────────

interface CodeBrainRow {
  key: string;
  avg_focus: number;
  total_mins: number;
  interactions: number;
  avg_undos: number;
}

interface CodeEegCorrelation {
  by_language: CodeBrainRow[];
  best_files: CodeBrainRow[];
  worst_files: CodeBrainRow[];
}

interface EegPoint {
  ts: number;
  metrics: string;
}

interface TimelineEvent {
  kind: string;
  title: string;
  detail: string;
  ts: number;
  eeg_focus: number | null;
}

interface FocusCommit {
  message: string;
  timestamp: number;
  focusScore: number;
  source: string; // "human" | "ai"
}

/**
 * Sidebar webview provider — shows live brain state, focus, and activity
 * in the NeuroSkill activity bar panel.
 */
/**
 * The page's one script: puts posted content in place, keeping which sections
 * are open, the scroll position and the focused button; sends button presses.
 */
const PAGE_SCRIPT = `
const vscode = acquireVsCodeApi();
const app = document.getElementById("app");
app.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.command) vscode.postMessage({ type: "command", command: b.dataset.command });
  else if (b.dataset.msg) vscode.postMessage({ type: b.dataset.msg, command: b.dataset.path });
});
window.addEventListener("message", (e) => {
  const msg = e.data;
  if (msg.type !== "render") return;
  const open = {};
  app.querySelectorAll("details[data-id]").forEach((d) => { open[d.dataset.id] = d.open; });
  const active = document.activeElement;
  const focusKey = active && (active.dataset.command || active.dataset.msg);
  const scroll = document.scrollingElement.scrollTop;
  app.innerHTML = msg.html;
  app.querySelectorAll("details[data-id]").forEach((d) => {
    if (d.dataset.id in open) d.open = open[d.dataset.id];
  });
  if (focusKey) {
    const again = app.querySelector('[data-command="' + focusKey + '"], [data-msg="' + focusKey + '"]');
    if (again) again.focus();
  }
  document.scrollingElement.scrollTop = scroll;
});
vscode.postMessage({ type: "ready" });
`;

/** A day counts toward the streak with this much deep work (time in files edited). */
const DEEP_WORK_DAY_MINS = 60;

export class SidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = "neuroskill.sidebar";

  private _view?: vscode.WebviewView;
  private _refreshTimer?: NodeJS.Timeout;
  private _logoUri?: string;
  private _client?: DaemonClient;
  private _aiTracker?: AIActivityTracker;
  private _pauseState?: PauseState;
  private _recentCommits: FocusCommit[] = [];
  private _result?: SidebarResult;
  /** The files the Files section lists: only these may be opened from it. */
  private _listedFiles = new Set<string>();
  /** What the page shows now: posted to it, and kept for a page built later. */
  private _fragment = "";

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _memento?: vscode.Memento,
  ) {}

  setPauseState(pause: PauseState): void {
    this._pauseState = pause;
    pause.onChange(() => this._refresh());
  }

  /** Show a command's answer at the top of the sidebar (opening it), in
   *  place of a notification that disappears. */
  async showResult(title: string, lines: string[], warning = false): Promise<void> {
    this._result = { title, lines, warning };
    await vscode.commands.executeCommand(`${SidebarProvider.viewType}.focus`);
    this._refresh();
  }

  /** The page as it looks now, without its script: for tests and pictures. */
  snapshotHtml(): string {
    return this._page(false);
  }

  setClient(client: DaemonClient): void {
    this._client = client;
  }

  setAITracker(tracker: AIActivityTracker): void {
    this._aiTracker = tracker;
  }

  /** Called from extension.ts when a git commit is detected. */
  recordCommit(message: string, focusScore: number, source: string): void {
    this._recentCommits.unshift({
      message: message.slice(0, 80),
      timestamp: Date.now(),
      focusScore,
      source,
    });
    if (this._recentCommits.length > 15) this._recentCommits.length = 15;
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _cancel: vscode.CancellationToken,
  ): void {
    this._view = webviewView;

    const logoOnDisk = vscode.Uri.joinPath(this._extensionUri, "icon.png");
    this._logoUri = webviewView.webview.asWebviewUri(logoOnDisk).toString();

    // Built once: later refreshes post their content into it, so open
    // sections, the scroll position and focus stay as they were. The page
    // goes in before the options: setting those reloads what is there, and an
    // empty page has no content security policy.
    this._fragment = this._getLoadingHtml();
    webviewView.webview.html = this._page(true);
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri],
    };
    webviewView.webview.onDidReceiveMessage((msg: { type?: string; command?: string }) => {
      if (msg?.type === "ready") {
        void webviewView.webview.postMessage({ type: "render", html: this._fragment });
      } else if (msg?.type === "command" && msg.command && SIDEBAR_COMMANDS.has(msg.command)) {
        void vscode.commands.executeCommand(msg.command);
      } else if (msg?.type === "dismissResult") {
        this._result = undefined;
        this._refresh();
      } else if (msg?.type === "openFile" && msg.command && this._listedFiles.has(msg.command)) {
        void vscode.window.showTextDocument(vscode.Uri.file(msg.command));
      } else if (msg?.type === "ackDisclaimer") {
        void this._memento?.update(DISCLAIMER_ACK, true);
        this._refresh();
      }
    });

    this._refresh();
    this._refreshTimer = setInterval(() => this._refresh(), 10_000);
    // "This file" follows the editor in front.
    const follow = vscode.window.onDidChangeActiveTextEditor(() => this._refresh());
    webviewView.onDidDispose(() => follow.dispose());

    webviewView.onDidDispose(() => {
      if (this._refreshTimer) clearInterval(this._refreshTimer);
      this._refreshTimer = undefined;
    });
  }

  dispose(): void {
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = undefined;
    }
    this._view = undefined;
  }

  /** Puts `fragment` on the page (or keeps it for when the page is built). */
  private _render(fragment: string): void {
    this._fragment = fragment;
    void this._view?.webview.postMessage({ type: "render", html: fragment });
  }

  private async _refresh(): Promise<void> {
    if (!this._view || !this._client) return;
    const config = getConfig();

    try {
      // Core brain state (always fetched)
      const [flowResp, fatigueResp, streakResp, taskResp, statusResp] = await Promise.allSettled([
        this._client.post<any>("/brain/flow-state", { windowSecs: 300 }),
        this._client.get<any>("/brain/fatigue"),
        this._client.post<any>("/brain/streak", { minDeepWorkMins: DEEP_WORK_DAY_MINS }),
        this._client.post<any>("/brain/task-type", {}),
        this._client.get<AppStatus>("/status"),
      ]);

      const flow = flowResp.status === "fulfilled" ? flowResp.value : null;
      const fatigue = fatigueResp.status === "fulfilled" ? fatigueResp.value : null;
      const streak = streakResp.status === "fulfilled" ? streakResp.value : null;
      const task = taskResp.status === "fulfilled" ? taskResp.value : null;
      const status = statusResp.status === "fulfilled" ? statusResp.value : null;
      // Nothing answered: the app is not there (or refused us).
      if (!flow && !fatigue && !streak && !task && !status) {
        this._render(this._getDisconnectedHtml());
        return;
      }

      // Feature-specific data (fetched in parallel, conditionally)
      const extras = await Promise.allSettled([
        config.eegHeatmap ? this._fetchHeatmap() : Promise.resolve(null),
        config.flowTriggers ? this._fetchFlowTriggers() : Promise.resolve(null),
        this._fetchAIInsights(),
        this._fetchThisFile(),
        this._fetchFiles(),
      ]);

      const heatmap = extras[0].status === "fulfilled" ? extras[0].value : null;
      const triggers = extras[1].status === "fulfilled" ? extras[1].value : null;
      const aiInsights = extras[2].status === "fulfilled" ? extras[2].value : null;
      this._thisFile = extras[3].status === "fulfilled" ? extras[3].value : null;
      this._files = extras[4].status === "fulfilled" ? extras[4].value : null;

      this._render(this._getHtml(flow, fatigue, streak, task, status, heatmap, triggers, aiInsights, config));
    } catch {
      this._render(this._getDisconnectedHtml());
    }
  }

  // ── Data fetchers ──────────────────────────────────────────────────────────

  private async _fetchHeatmap(): Promise<{ points: { ts: number; focus: number; file?: string }[] } | null> {
    if (!this._client) return null;
    const now = Math.floor(Date.now() / 1000);
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const dayStart = Math.floor(midnight.getTime() / 1000); // local midnight

    const [eegData, timeline] = await Promise.allSettled([
      this._client.post<EegPoint[]>("/brain/eeg-range", { from: dayStart, to: now, maxPoints: 120 }),
      this._client.post<TimelineEvent[]>("/activity/timeline", { since: dayStart, limit: 200 }),
    ]);

    const eeg = eegData.status === "fulfilled" ? eegData.value : null;
    const tl = timeline.status === "fulfilled" ? timeline.value : null;
    if (!eeg || eeg.length === 0) return null;

    const points = eeg.map((p) => {
      let focus = 0;
      try {
        const m = typeof p.metrics === "string" ? JSON.parse(p.metrics) : p.metrics;
        // `focus` is the 0–100 score; `bar` is a band-power ratio, not a score.
        focus = m.focus ?? 0;
      } catch { /* ignore */ }

      // Find closest timeline event for file label.
      let file: string | undefined;
      if (tl) {
        const closest = tl
          .filter((e) => e.kind === "file" && Math.abs(e.ts - p.ts) < 30)
          .sort((a, b) => Math.abs(a.ts - p.ts) - Math.abs(b.ts - p.ts))[0];
        if (closest) file = closest.title.split("/").pop();
      }
      return { ts: p.ts, focus, file };
    });

    return { points };
  }

  private async _fetchFlowTriggers(): Promise<{
    bestLanguages: { lang: string; focus: number }[];
    bestHours: number[];
    cycleMins: number;
    flowKillers: { app: string; drop: number }[];
  } | null> {
    if (!this._client) return null;

    const weekAgo = Math.floor(Date.now() / 1000) - 7 * 86400;
    const [codeEeg, hours, breakT, context] = await Promise.allSettled([
      this._client.post<CodeEegCorrelation>("/brain/code-eeg", { since: weekAgo }),
      this._client.post<{ best_hours: number[] }>("/brain/optimal-hours", { since: weekAgo, topN: 3 }),
      this._client.post<{ natural_cycle_mins: number | null }>("/brain/break-timing", { since: weekAgo }),
      this._client.post<{ from_zone: string; to_zone: string; avg_focus_at_switch: number | null }[]>(
        "/brain/context-cost", { since: weekAgo }),
    ]);

    const ce = codeEeg.status === "fulfilled" ? codeEeg.value : null;
    const hr = hours.status === "fulfilled" ? hours.value : null;
    const br = breakT.status === "fulfilled" ? breakT.value : null;
    const cx = context.status === "fulfilled" ? context.value : null;

    const bestLanguages = (ce?.by_language ?? [])
      .filter((r) => r.avg_focus > 0 && r.total_mins > 5)
      .sort((a, b) => b.avg_focus - a.avg_focus)
      .slice(0, 4)
      .map((r) => ({ lang: r.key, focus: r.avg_focus }));

    const flowKillers = (cx ?? [])
      .filter((r): r is typeof r & { avg_focus_at_switch: number } =>
        r.avg_focus_at_switch !== null && r.avg_focus_at_switch > 0)
      .sort((a, b) => a.avg_focus_at_switch - b.avg_focus_at_switch)
      .slice(0, 3)
      .map((r) => ({ app: r.to_zone, drop: r.avg_focus_at_switch }));

    return {
      bestLanguages,
      bestHours: hr?.best_hours ?? [],
      cycleMins: br?.natural_cycle_mins ?? 0,
      flowKillers,
    };
  }

  // ── HTML renderers ─────────────────────────────────────────────────────────

  private _logoHeader(): string {
    return `<div class="logo-header">
      <img src="${this._logoUri}" alt="NeuroSkill" class="logo" />
      <span class="logo-text">NeuroSkill</span>
    </div>`;
  }

  /** The research-use notice: in full until acknowledged, then one line. */
  private _disclaimerFooter(): string {
    if (this._memento?.get<boolean>(DISCLAIMER_ACK)) {
      return `<div class="disclaimer short" role="note" title="${escapeHtml(tr("sidebar.disclaimer"))}">
      <span class="disclaimer-icon" aria-hidden="true">⚠️</span>
      <span class="disclaimer-text">${tr("sidebar.disclaimer.short")}</span>
    </div>`;
    }
    return `<div class="disclaimer" role="note">
      <span class="disclaimer-icon" aria-hidden="true">⚠️</span>
      <span class="disclaimer-text">${tr("sidebar.disclaimer")}</span>
      <button class="link" data-msg="ackDisclaimer">${tr("sidebar.disclaimer.ack")}</button>
    </div>`;
  }

  /** The page, built once. `script`: false for a static picture of it. */
  private _page(script: boolean): string {
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    const csp = [
      "default-src 'none'",
      `img-src ${this._view?.webview.cspSource ?? ""} data:`,
      "style-src 'unsafe-inline'",
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="${escapeHtml(vscode.env.language)}"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
${this._styles()}
</head>
<body><div class="container" id="app">${this._fragment}</div>
${script ? `<script nonce="${nonce}">${PAGE_SCRIPT}</script>` : ""}
</body></html>`;
  }

  /** The actions, as buttons: what was in the command palette only. */
  private _actions(): string {
    const paused = this._pauseState?.isPaused() ?? false;
    const button = (command: string, key: string) =>
      `<button class="action" data-command="${command}">${tr(key)}</button>`;
    return `<div class="actions" role="toolbar" aria-label="${escapeHtml(tr("sidebar.actions"))}">
      ${button("neuroskill.togglePause", paused ? "sidebar.action.resume" : "sidebar.action.pause")}
      ${button("neuroskill.takeBreak", "sidebar.action.break")}
      ${button("neuroskill.toggleFlowShield", "sidebar.action.shield")}
      ${button("neuroskill.showReport", "sidebar.action.report")}
      ${button("neuroskill.bestTimeToCode", "sidebar.action.bestTime")}
      ${button("neuroskill.amIStuck", "sidebar.action.stuck")}
    </div>`;
  }

  /** A command's answer, until closed. */
  private _resultCard(): string {
    const r = this._result;
    if (!r) return "";
    return `<section class="result${r.warning ? " warning" : ""}" role="status" aria-live="polite">
      <div class="result-head">
        <strong>${escapeHtml(r.title)}</strong>
        <button class="link" data-msg="dismissResult" aria-label="${escapeHtml(tr("sidebar.result.close"))}">✕</button>
      </div>
      ${r.lines.map((l) => `<div class="result-line">${escapeHtml(l)}</div>`).join("")}
    </section>`;
  }

  /** Where the score comes from: EEG with the editor, or the editor alone. */
  private _sourceLine(flow: any, status: AppStatus | null): string {
    const recording = status?.state === "connected";
    if (!recording) {
      return `<span class="source">${tr("sidebar.source.editor")}</span>`;
    }
    const device = escapeHtml(status?.device_name || status?.target_display_name || "EEG");
    const qualities = (status?.channel_quality ?? []).filter((q) => QUALITY_ORDER.includes(q));
    // The weakest channel is what limits the reading.
    const worst = qualities.sort((a, b) => QUALITY_ORDER.indexOf(a) - QUALITY_ORDER.indexOf(b))[0];
    const line = worst
      ? tr("sidebar.source.eegQuality", device, tr(`sidebar.quality.${worst}`))
      : tr("sidebar.source.eeg", device);
    const waiting = flow?.avg_focus == null ? ` · ${tr("sidebar.source.waiting")}` : "";
    return `<span class="source eeg">${line}${waiting}</span>`;
  }

  /** Convert daemon task_type identifiers like "deep_work" into human labels. */
  private _formatTaskType(t: string | undefined | null): string {
    if (!t) return tr("sidebar.mode.unknown");
    const key = `sidebar.mode.${t}`;
    const localized = tr(key);
    if (localized !== key) return localized;
    return t.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }

  private _getLoadingHtml(): string {
    return `${this._logoHeader()}<p class="muted" role="status">${tr("sidebar.connecting")}</p>${this._disclaimerFooter()}`;
  }

  private _getDisconnectedHtml(): string {
    return `${this._logoHeader()}
  ${this._resultCard()}
  <p class="muted" role="status">${tr("sidebar.disconnected")}</p>
  <p class="hint">${tr("sidebar.disconnected.hint")}</p>
  <div class="actions"><button class="action" data-command="neuroskill.reconnect">${tr("sidebar.action.reconnect")}</button></div>
  ${this._disclaimerFooter()}`;
  }

  private _getHtml(flow: any, fatigue: any, streak: any, task: any, status: AppStatus | null,
    heatmap: any, triggers: any, aiInsights: any, config: any): string {

    const focusScore = flow?.score?.toFixed(0) ?? "—";
    const inFlow = flow?.in_flow ?? false;
    const flowMins = flow?.duration_secs ? Math.floor(flow.duration_secs / 60) : 0;
    const isFatigued = fatigue?.fatigued ?? false;
    const deepMins = streak?.today_deep_mins ?? 0;
    const streakDays = streak?.current_streak_days ?? 0;
    const taskType = this._formatTaskType(task?.task_type);
    const focusColor = inFlow ? "#22c55e" : (Number(focusScore) > 60 ? "#a78bfa" : "#f59e0b");
    const focusLabel = inFlow
      ? tr("sidebar.inFlow", flowMins)
      : tr("sidebar.focusScore", focusScore);
    const aiRatio = this._aiTracker ? this._aiTracker.getOverallAIRatio() : 0;

    const card = (icon: string, label: string, value: string, hint = "") =>
      `<div class="metric-card" role="group" aria-label="${escapeHtml(`${label}: ${value}`)}">
      <span class="metric-icon" aria-hidden="true">${icon}</span>
      <span class="metric-label">${label}</span>
      <span class="metric-value">${value}</span>
      ${hint ? `<span class="metric-hint">${hint}</span>` : ""}
    </div>`;
    const energy = isFatigued ? tr("sidebar.energy.fatigued") : tr("sidebar.energy.good");
    const deepWork = tr("sidebar.deepWork.today", deepMins);
    const streakValue = streakDays > 0 ? tr("sidebar.streak.days", streakDays) : "—";

    return `${this._logoHeader()}
  ${this._resultCard()}

  <div class="metric-card main">
    <div class="focus-ring" style="--color: ${focusColor}" role="img" aria-label="${escapeHtml(tr("sidebar.focusAria", focusScore))}">
      <span class="focus-value" aria-hidden="true">${focusScore}</span>
    </div>
    <span class="focus-label">${focusLabel}</span>
    ${this._sourceLine(flow, status)}
    ${aiRatio > 0.01 ? `<span class="ai-ratio">${tr("sidebar.humanAiRatio", ((1 - aiRatio) * 100).toFixed(0), (aiRatio * 100).toFixed(0))}</span>` : ""}
  </div>

  ${this._actions()}

  <div class="grid">
    ${card(isFatigued ? "🔴" : "🟢", tr("sidebar.energy"), energy)}
    ${card("🧠", tr("sidebar.mode"), escapeHtml(taskType))}
    ${card("⏱", tr("sidebar.deepWork"), deepWork, deepMins === 0 ? tr("sidebar.deepWork.hint") : "")}
    ${card("⚡", tr("sidebar.streak"), streakValue, streakDays > 0 ? "" : tr("sidebar.streak.hint", DEEP_WORK_DAY_MINS))}
  </div>

  ${fatigue?.suggestion ? `<div class="suggestion" role="note">${escapeHtml(fatigue.suggestion)}</div>` : ""}

  ${this._renderThisFile()}
  ${config.eegHeatmap ? this._renderHeatmap(heatmap) : ""}
  ${this._renderFiles()}
  ${config.flowTriggers ? this._renderFlowTriggers(triggers) : ""}
  ${config.focusCommits ? this._renderCommits() : ""}
  ${this._renderAIInsights(aiInsights)}

  ${this._disclaimerFooter()}`;
  }

  // ── Feature 8: EEG Heatmap ─────────────────────────────────────────────────

  private _renderHeatmap(data: any): string {
    if (!data?.points?.length) return "";

    const points: { ts: number; focus: number; file?: string }[] = data.points;
    const width = 280;
    const height = 36;
    const padding = 2;

    const minTs = points[0].ts;
    const maxTs = points[points.length - 1].ts;
    const range = maxTs - minTs || 1;

    const pathParts = points.map((p, i) => {
      const x = padding + ((p.ts - minTs) / range) * (width - padding * 2);
      const y = height - padding - (p.focus / 100) * (height - padding * 2);
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(" ");

    // Color stops for gradient.
    const gradStops = points.map((p) => {
      const pct = ((p.ts - minTs) / range * 100).toFixed(1);
      const color = p.focus > 70 ? "#22c55e" : p.focus > 40 ? "#f59e0b" : "#ef4444";
      return `<stop offset="${pct}%" stop-color="${color}"/>`;
    }).join("");

    // Clock times across what was recorded: the start, the end and two between.
    const clock = (ts: number) =>
      new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const ticks = range > 1 ? [0, 1 / 3, 2 / 3, 1] : [0];
    const labels = ticks.map((t) => `<span>${clock(minTs + t * range)}</span>`).join("");
    // The latest value in words as well as colour.
    const now = points[points.length - 1].focus;
    const level = tr(now > 70 ? "sidebar.level.high" : now > 40 ? "sidebar.level.medium" : "sidebar.level.low");
    const nowLine = tr("sidebar.timeline.now", now.toFixed(0), level, clock(minTs), clock(maxTs));

    return `
    <details class="section" data-id="timeline" open>
      <summary class="section-title">${tr("sidebar.section.focusTimeline")}</summary>
      <div class="timeline-now">${nowLine}</div>
      <svg width="100%" height="${height}" class="heatmap" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(nowLine)}">
        <defs>
          <linearGradient id="hg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${width}" y2="0">${gradStops}</linearGradient>
        </defs>
        <path d="${pathParts}" fill="none" stroke="url(#hg)" stroke-width="2" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      </svg>
      <div class="hour-labels" aria-hidden="true">${labels}</div>
    </details>`;
  }

  // ── Feature 5: Flow Triggers ───────────────────────────────────────────────

  private _renderFlowTriggers(data: any): string {
    if (!data) return "";

    const items: string[] = [];

    if (data.bestLanguages?.length > 0) {
      const top = data.bestLanguages[0];
      items.push(`<li>${tr("sidebar.trigger.bestLanguage", `<strong>${escapeHtml(top.lang)}</strong>`, top.focus.toFixed(0))}</li>`);
    }
    if (data.bestHours?.length > 0) {
      items.push(`<li>${tr("sidebar.trigger.peakHours", `<strong>${data.bestHours.map((h: number) => `${h}:00`).join(", ")}</strong>`)}</li>`);
    }
    if (data.cycleMins > 0) {
      items.push(`<li>${tr("sidebar.trigger.cycle", `<strong>${data.cycleMins}</strong>`)}</li>`);
    }
    if (data.flowKillers?.length > 0) {
      const worst = data.flowKillers[0];
      items.push(`<li>${tr("sidebar.trigger.flowKiller", `<strong>${escapeHtml(worst.app)}</strong>`, worst.drop.toFixed(0))}</li>`);
    }

    if (items.length === 0) return "";

    return `
    <details class="section" data-id="flowRecipe">
      <summary class="section-title">${tr("sidebar.section.flowRecipe")}</summary>
      <ul class="trigger-list">${items.join("")}</ul>
    </details>`;
  }

  // ── Feature 6: Focus Commits ───────────────────────────────────────────────

  private _renderCommits(): string {
    if (this._recentCommits.length === 0) return "";

    const rows = this._recentCommits.slice(0, 8).map((c) => {
      const icon = c.source === "ai" ? "🤖" : "👤";
      const color = c.focusScore > 70 ? "#22c55e" : c.focusScore > 40 ? "#f59e0b" : "#ef4444";
      const badge = c.source === "ai"
        ? `<span class="commit-badge" style="color: var(--vscode-descriptionForeground)">AI</span>`
        : `<span class="commit-badge" style="color: ${color}">${c.focusScore.toFixed(0)}</span>`;
      return `<div class="commit-row"><span aria-hidden="true">${icon}</span> ${badge} <span class="commit-msg">${escapeHtml(c.message)}</span></div>`;
    }).join("");

    return `
    <details class="section" data-id="commits">
      <summary class="section-title">${tr("sidebar.section.recentCommits")}</summary>
      ${rows}
    </details>`;
  }

  // ── Per file ───────────────────────────────────────────────────────────────

  private _thisFile: { path: string; stats: FileStats | null } | null = null;
  private _files: CodeEegCorrelation | null = null;

  /** The file in the editor, if it is a file on disk. */
  private static _activePath(): string | undefined {
    const doc = vscode.window.activeTextEditor?.document;
    return doc && doc.uri.scheme === "file" ? doc.uri.fsPath : undefined;
  }

  private async _fetchThisFile(): Promise<{ path: string; stats: FileStats | null } | null> {
    const path = SidebarProvider._activePath();
    if (!path || !this._client) return null;
    const since = Math.floor(Date.now() / 1000) - FILE_WINDOW_DAYS * 86_400;
    return { path, stats: await this._client.post<FileStats>("/brain/file-stats", { path, since }) };
  }

  private async _fetchFiles(): Promise<CodeEegCorrelation | null> {
    if (!this._client) return null;
    const since = Math.floor(Date.now() / 1000) - FILE_WINDOW_DAYS * 86_400;
    return this._client.post<CodeEegCorrelation>("/brain/code-eeg", { since });
  }

  /** The file in front: time, focus beside your average, edits, AI, per day. */
  private _renderThisFile(): string {
    const head = `<details class="section" data-id="thisFile" open>
      <summary class="section-title">${tr("sidebar.section.thisFile", FILE_WINDOW_DAYS)}</summary>`;
    const t = this._thisFile;
    if (!t) return `${head}<p class="hint">${tr("sidebar.file.noFile")}</p></details>`;
    const name = `<div class="file-name" title="${escapeHtml(t.path)}">${escapeHtml(baseName(t.path))}</div>`;
    const s = t.stats;
    if (!s || s.sessions === 0) {
      return `${head}${name}<p class="hint">${tr("sidebar.file.none", FILE_WINDOW_DAYS)}</p></details>`;
    }
    const rows: string[] = [tr("sidebar.file.time", formatDuration(s.total_secs), s.sessions)];
    if (s.avg_focus != null) {
      const here = s.avg_focus.toFixed(0);
      if (s.overall_focus != null) {
        const d = s.avg_focus - s.overall_focus;
        rows.push(tr("sidebar.file.focus", here, s.overall_focus.toFixed(0), `${d >= 0 ? "+" : ""}${d.toFixed(0)}`));
      } else {
        rows.push(tr("sidebar.file.focusNoAvg", here));
      }
    } else {
      rows.push(tr("sidebar.file.noEeg"));
    }
    rows.push(tr("sidebar.file.edits", s.lines_added, s.lines_removed, s.undos));
    if (s.ai_shown + s.ai_accepted > 0) rows.push(tr("sidebar.file.ai", s.ai_accepted, Math.max(s.ai_shown, s.ai_accepted)));
    return `${head}${name}
      <ul class="file-stats">${rows.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
      ${this._renderDays(s)}
      <div class="actions"><button class="action" data-command="neuroskill.analyzeFile">${tr("sidebar.action.analyze")}</button></div>
    </details>`;
  }

  /** The last days as bars: height for time, colour (and label) for focus. */
  private _renderDays(s: FileStats): string {
    const today = Math.floor(Date.now() / 1000 / 86_400);
    const days = Array.from({ length: FILE_WINDOW_DAYS }, (_, i) => today - (FILE_WINDOW_DAYS - 1 - i));
    const byDay = new Map(s.by_day.map((d) => [Math.floor(d.day_start / 86_400), d]));
    const max = Math.max(1, ...s.by_day.map((d) => d.secs));
    const bars = days.map((day) => {
      const d = byDay.get(day);
      const date = new Date(day * 86_400_000).toLocaleDateString([], { weekday: "short" });
      const secs = d?.secs ?? 0;
      const f = d?.avg_focus;
      const color = f == null ? "var(--vscode-descriptionForeground)" : f > 70 ? "#22c55e" : f > 40 ? "#f59e0b" : "#ef4444";
      const label = f == null ? tr("sidebar.file.dayNoFocus", date, formatDuration(secs)) : tr("sidebar.file.day", date, formatDuration(secs), f.toFixed(0));
      const h = d ? Math.max(3, Math.round((secs / max) * 28)) : 1;
      return `<div class="day" title="${escapeHtml(label)}"><div class="day-bar" style="height:${h}px;background:${color}"></div><span>${escapeHtml(date.slice(0, 2))}</span></div>`;
    }).join("");
    return `<div class="days" role="img" aria-label="${escapeHtml(tr("sidebar.file.daysAria", FILE_WINDOW_DAYS))}">${bars}</div>`;
  }

  /** Files with the best and the hardest focus: each opens on a click. */
  private _renderFiles(): string {
    const f = this._files;
    const best = f?.best_files ?? [];
    const worst = (f?.worst_files ?? []).filter((w) => !best.some((b) => b.key === w.key));
    this._listedFiles = new Set([...best, ...worst].map((r) => r.key));
    if (best.length + worst.length === 0) return "";
    const list = (rows: CodeBrainRow[]) =>
      rows.slice(0, 3).map((r) =>
        `<li><button class="file-link" data-msg="openFile" data-path="${escapeHtml(r.key)}" title="${escapeHtml(r.key)}">${escapeHtml(baseName(r.key))}</button>
          <span class="muted">${escapeHtml(tr("sidebar.files.entry", r.avg_focus.toFixed(0), formatDuration(r.total_mins * 60)))}</span></li>`,
      ).join("");
    return `<details class="section" data-id="files">
      <summary class="section-title">${tr("sidebar.section.files", FILE_WINDOW_DAYS)}</summary>
      ${best.length ? `<div class="files-head">${tr("sidebar.files.best")}</div><ul class="files">${list(best)}</ul>` : ""}
      ${worst.length ? `<div class="files-head">${tr("sidebar.files.worst")}</div><ul class="files">${list(worst)}</ul>` : ""}
    </details>`;
  }

  // ── AI Deep Analytics ──────────────────────────────────────────────────────

  private async _fetchAIInsights(): Promise<any> {
    if (!this._client) return null;
    const weekAgo = Math.floor(Date.now() / 1000) - 7 * 86400;
    return this._client.post<any>("/brain/ai-deep-analytics", { since: weekAgo });
  }

  private _renderAIInsights(data: any): string {
    if (!data) return "";

    const lc = data.lifecycle ?? {};
    const dep = data.dependency ?? {};
    const eff = data.effectiveness ?? {};
    const cog = data.cognition ?? {};
    const qual = data.quality ?? {};

    const items: string[] = [];

    // Survival rate.
    const survival = lc.survival_rate ?? 0;
    const survivalPct = (survival * 100).toFixed(0);
    const survivalColor = survival > 0.8 ? "#22c55e" : survival > 0.5 ? "#f59e0b" : "#ef4444";
    items.push(`<div class="ai-metric">
      <span class="ai-metric-label">${tr("sidebar.ai.survival")}</span>
      <div class="ai-bar" aria-hidden="true"><div class="ai-bar-fill" style="width:${survivalPct}%;background:${survivalColor}"></div></div>
      <span class="ai-metric-value">${survivalPct}%</span>
    </div>`);

    // Refinement rate.
    if (lc.accepted > 0) {
      const refinePct = ((lc.refinement_rate ?? 0) * 100).toFixed(0);
      items.push(`<div class="ai-metric">
        <span class="ai-metric-label">${tr("sidebar.ai.refinement")}</span>
        <span class="ai-metric-value">${tr("sidebar.ai.refinementValue", refinePct, lc.accepted)}</span>
      </div>`);
    }

    // Focus delta.
    if (cog.focus_delta !== null && cog.focus_delta !== undefined) {
      const delta = cog.focus_delta as number;
      const sign = delta >= 0 ? "+" : "";
      const color = delta >= 0 ? "#22c55e" : "#ef4444";
      items.push(`<div class="ai-metric">
        <span class="ai-metric-label">${tr("sidebar.ai.focusDelta")}</span>
        <span class="ai-metric-value" style="color:${color}">${tr("sidebar.ai.points", `${sign}${delta.toFixed(1)}`)}</span>
      </div>`);
    }

    // Best AI language.
    const langs = eff.by_language ?? [];
    if (langs.length > 0) {
      const best = langs[0];
      items.push(`<div class="ai-metric">
        <span class="ai-metric-label">${tr("sidebar.ai.bestLanguage")}</span>
        <span class="ai-metric-value">${tr("sidebar.ai.bestLanguageValue", escapeHtml(best.language), best.accepted)}</span>
      </div>`);
    }

    // Dependency.
    const active = dep.active_invocations ?? 0;
    const passive = dep.passive_invocations ?? 0;
    if (active + passive > 0) {
      const activePct = Math.round((active / (active + passive)) * 100);
      items.push(`<div class="ai-metric">
        <span class="ai-metric-label">${tr("sidebar.ai.invocations")}</span>
        <span class="ai-metric-value">${tr("sidebar.ai.invocationsValue", activePct, 100 - activePct)}</span>
      </div>`);
    }

    // Undo rate.
    if (qual.ai_undo_rate > 0) {
      items.push(`<div class="ai-metric">
        <span class="ai-metric-label">${tr("sidebar.ai.undoRate")}</span>
        <span class="ai-metric-value">${(qual.ai_undo_rate * 100).toFixed(1)}%</span>
      </div>`);
    }

    if (items.length === 0) return "";

    return `
    <details class="section" data-id="aiInsights">
      <summary class="section-title">${tr("sidebar.section.aiInsights")}</summary>
      ${items.join("")}
    </details>`;
  }

  // ── Styles ─────────────────────────────────────────────────────────────────

  private _styles(): string {
    return `<style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      body {
        font-family: var(--vscode-font-family);
        font-size: var(--vscode-font-size);
        color: var(--vscode-foreground);
        background: transparent;
        padding: 12px 14px;
      }
      .container { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
      .logo-header {
        display: flex; align-items: center; gap: 8px;
        padding: 4px 0 8px;
        border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.18));
      }
      .logo { width: 28px; height: 28px; border-radius: 50%; }
      .logo-text { font-size: 13px; font-weight: 600; letter-spacing: 0.3px; }
      /* Cards: pick a background that contrasts with the sidebar in both
         dark and light themes. editorWidget-background is the standard
         "raised surface" colour and falls through to a translucent layer
         when the active theme doesn't define it. */
      .metric-card {
        background: var(--vscode-editorWidget-background, var(--vscode-input-background, rgba(127,127,127,0.08)));
        border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
        border-radius: 6px; padding: 10px 8px;
        display: flex; flex-direction: column; align-items: center;
        justify-content: center; gap: 4px;
        min-height: 72px;
        text-align: center;
      }
      .metric-card.main { padding: 16px 12px; min-height: 0; }
      .focus-ring {
        width: 64px; height: 64px; border-radius: 50%;
        border: 3px solid var(--color, #a78bfa);
        display: flex; align-items: center; justify-content: center;
        box-shadow: 0 0 12px color-mix(in srgb, var(--color, #a78bfa) 35%, transparent);
      }
      .focus-value { font-size: 22px; font-weight: 700; color: var(--color, #a78bfa); line-height: 1; font-variant-numeric: tabular-nums; }
      .focus-label { margin-top: 6px; font-size: 12px; color: var(--vscode-descriptionForeground); line-height: 1.3; }
      .ai-ratio { font-size: 10px; color: var(--vscode-descriptionForeground); margin-top: 2px; line-height: 1.3; }
      .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .metric-icon { font-size: 16px; line-height: 1; }
      .metric-label {
        font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px;
        color: var(--vscode-descriptionForeground);
        line-height: 1.2;
      }
      .metric-value {
        font-size: 12px; font-weight: 600;
        line-height: 1.3;
        word-break: break-word;
      }
      .suggestion {
        font-size: 11px; padding: 8px; border-radius: 4px;
        color: var(--vscode-editorWarning-foreground, #f59e0b);
        background: var(--vscode-inputValidation-warningBackground, rgba(245,158,11,0.1));
        border: 1px solid var(--vscode-inputValidation-warningBorder, rgba(245,158,11,0.3));
      }
      .muted { color: var(--vscode-descriptionForeground); text-align: center; padding: 20px 0; }
      .hint { font-size: 11px; color: var(--vscode-descriptionForeground); text-align: center; }

      /* Collapsible sections */
      .section { margin-top: 4px; }
      .section-title {
        font-size: 11px; font-weight: 600; text-transform: uppercase;
        letter-spacing: 0.5px; cursor: pointer; padding: 6px 0;
        color: var(--vscode-descriptionForeground);
        border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.1));
        list-style: none;
      }
      .section-title::before { content: "▶ "; font-size: 8px; }
      details[open] > .section-title::before { content: "▼ "; }

      /* Heatmap */
      .heatmap { display: block; margin: 8px 0; max-width: 100%; }
      .hour-labels {
        display: flex; justify-content: space-between;
        font-size: 9px; color: var(--vscode-descriptionForeground);
      }

      /* Flow triggers */
      .trigger-list {
        list-style: none; padding: 8px 4px 4px;
        font-size: 12px; line-height: 1.7;
      }
      .trigger-list li::before { content: "→ "; color: var(--vscode-descriptionForeground); }

      /* Commits */
      .commit-row {
        display: flex; align-items: center; gap: 6px;
        padding: 5px 4px; font-size: 11px;
        border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.18));
      }
      .commit-row:last-child { border-bottom: none; }
      .commit-badge {
        font-weight: 700; font-size: 10px; min-width: 20px; text-align: center;
      }
      .commit-msg {
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1;
      }

      /* AI Insights */
      .ai-metric {
        display: flex; align-items: center; gap: 6px;
        padding: 6px 4px; font-size: 11px;
        border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.18));
      }
      .ai-metric:last-child { border-bottom: none; }
      .ai-metric-label {
        color: var(--vscode-descriptionForeground); min-width: 100px; flex-shrink: 0;
      }
      .ai-metric-value { font-weight: 600; margin-left: auto; text-align: right; }
      .ai-bar {
        flex: 1; height: 6px; border-radius: 3px;
        background: var(--vscode-progressBar-background, var(--vscode-scrollbarSlider-background, rgba(127,127,127,0.30)));
        overflow: hidden; min-width: 60px;
      }
      .ai-bar-fill { height: 100%; border-radius: 3px; transition: width 0.3s; }

      /* Per file */
      .file-name { font-weight: 600; font-size: 12px; margin: 6px 0 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .file-stats { list-style: none; font-size: 11px; line-height: 1.7; padding: 2px 0; }
      .days { display: flex; gap: 4px; align-items: flex-end; height: 44px; margin: 4px 0 6px; }
      .day { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 2px; height: 100%; }
      .day-bar { width: 100%; max-width: 18px; border-radius: 2px; }
      .day span { font-size: 9px; color: var(--vscode-descriptionForeground); }
      .files-head { font-size: 10px; text-transform: uppercase; letter-spacing: .5px; color: var(--vscode-descriptionForeground); margin-top: 6px; }
      .files { list-style: none; font-size: 11px; line-height: 1.8; }
      .files .muted { margin-left: 4px; }
      .file-link {
        font: inherit; background: none; border: none; padding: 0; cursor: pointer;
        color: var(--vscode-textLink-foreground, #3794ff); max-width: 60%; overflow: hidden;
        text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom;
      }
      .file-link:hover { text-decoration: underline; }
      /* Where the score comes from */
      .source { font-size: 10px; color: var(--vscode-descriptionForeground); line-height: 1.3; }
      .source.eeg::before { content: "● "; color: #22c55e; }
      /* Actions */
      .actions { display: flex; flex-wrap: wrap; gap: 6px; }
      .action, .link {
        font: inherit; font-size: 11px; cursor: pointer; border-radius: 4px;
        color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
        background: var(--vscode-button-secondaryBackground, rgba(127,127,127,0.15));
        border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
        padding: 3px 8px;
      }
      .action:hover, .link:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(127,127,127,0.25)); }
      .action:focus-visible, .link:focus-visible, summary:focus-visible {
        outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: 1px;
      }
      .link { background: transparent; border: none; padding: 2px 4px; white-space: nowrap; align-self: center; }
      /* A command's answer */
      .result {
        border: 1px solid var(--vscode-focusBorder, rgba(128,128,128,0.4));
        border-radius: 6px; padding: 8px 10px; font-size: 12px; line-height: 1.5;
      }
      .result.warning { border-color: var(--vscode-inputValidation-warningBorder, #b89500); }
      .result-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; }
      .metric-hint { font-size: 10px; color: var(--vscode-descriptionForeground); line-height: 1.3; }
      .timeline-now { font-size: 11px; color: var(--vscode-descriptionForeground); margin: 6px 0 2px; }
      .disclaimer.short { padding: 4px 8px; font-size: 10px; }
      /* Research-use disclaimer */
      .disclaimer {
        margin-top: 12px;
        padding: 8px 10px;
        display: flex; gap: 6px; align-items: flex-start;
        border-radius: 4px;
        font-size: 10px; line-height: 1.4;
        color: var(--vscode-editorWarning-foreground, #f59e0b);
        background: var(--vscode-inputValidation-warningBackground, rgba(245, 158, 11, 0.08));
        border: 1px solid var(--vscode-inputValidation-warningBorder, rgba(245, 158, 11, 0.3));
      }
      .disclaimer-icon { flex-shrink: 0; }
      .disclaimer-text { opacity: 0.95; }
    </style>`;
  }
}
