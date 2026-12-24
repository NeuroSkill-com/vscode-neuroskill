import * as vscode from "vscode";
import { readAuthToken, tokenPath } from "./auth";
import { getConfig, getDaemonUrl, discoverDaemonPort, type Config } from "./config";
import { EventCollector, type VscodeEvent } from "./events";
import { BrainMonitor } from "./brain";
import { DaemonClient } from "./daemon-client";
import { AIActivityTracker } from "./ai-tracker";
import { FILE_WINDOW_DAYS, type FileStats, SidebarProvider, formatDuration } from "./sidebar";
import { ChatViewProvider } from "./chat/view";
import { FixWithChat, diagnosticPrompt } from "./chat/editor";
import { NeuroSkillCompletions, learnOnSave } from "./completion";
import { FocusCodeLensProvider } from "./codelens-provider";
import { PauseState } from "./pause-state";
import { getOutputChannel, log, disposeOutput } from "./output";
import { notify } from "./notifier";
import { ValidationManager } from "./validation";
import { loadBundle, tr } from "./l10n";

let collector: EventCollector | undefined;
let flushTimer: NodeJS.Timeout | undefined;
let connectionItem: vscode.StatusBarItem | undefined;
let brainMonitor: BrainMonitor | undefined;
let cachedToken: string | undefined;
/** The app answered; it is not running; or it refused our token. */
type Connection = "connected" | "disconnected" | "unauthorized";
let connection: Connection = "disconnected";
let eventsSent = 0;

/** A command's answer: in the sidebar, which stays; a notification without it. */
async function showResult(title: string, lines: string[], warning = false): Promise<void> {
  if (sidebarProvider) {
    await sidebarProvider.showResult(title, lines, warning);
    return;
  }
  const text = `${title}: ${lines.join(" · ")}`;
  if (warning) vscode.window.showWarningMessage(text);
  else vscode.window.showInformationMessage(text);
}

function setConnection(next: Connection): void {
  if (next === connection) return;
  if (next === "unauthorized") log.warn(tr("output.tokenRejected", tokenPath()));
  connection = next;
  updateConnectionStatus();
}

// Feature instances
let daemonClient: DaemonClient | undefined;
let aiTracker: AIActivityTracker | undefined;
let sidebarProvider: SidebarProvider | undefined;
let codeLensProvider: FocusCodeLensProvider | undefined;
let pauseState: PauseState | undefined;
let validation: ValidationManager | undefined;

function updateConnectionStatus(): void {
  if (!connectionItem) return;
  if (connection === "connected") {
    connectionItem.text = tr("connect.connected");
    connectionItem.tooltip = tr("connect.connectedTooltip", eventsSent);
    connectionItem.color = undefined;
    connectionItem.backgroundColor = undefined;
  } else {
    // Says why, not only that it is not connected.
    connectionItem.text = connection === "unauthorized" ? tr("connect.unauthorizedShort") : tr("connect.notRunningShort");
    connectionItem.tooltip =
      connection === "unauthorized" ? tr("connect.unauthorizedTooltip") : tr("connect.disconnectedTooltip");
    connectionItem.color = new vscode.ThemeColor("statusBarItem.warningForeground");
    connectionItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const config = getConfig();
  if (!config.enabled) return;

  // Load i18n bundle for the current locale before any t() call below.
  loadBundle(context.extensionUri.fsPath);

  // Output channel — first thing so all subsequent code can log.
  const channel = getOutputChannel();
  context.subscriptions.push(channel);
  log.info(tr("output.startupBanner", config.daemonHost, config.daemonPort || "auto"));

  cachedToken = readAuthToken();

  // ── Commands (registered FIRST so any status bar item or external
  //     trigger always finds a handler, even if a later init step throws.
  //     Handlers safely guard their dependencies with `?.`) ───────────────
  context.subscriptions.push(
    vscode.commands.registerCommand("neuroskill.reconnect", async () => {
      cachedToken = readAuthToken();
      daemonClient?.setToken(cachedToken);
      const port = await discoverDaemonPort(config);
      let next: Connection = "disconnected";
      try {
        const headers: Record<string, string> = {};
        if (cachedToken) headers["Authorization"] = `Bearer ${cachedToken}`;
        const resp = await fetch(`http://${config.daemonHost}:${port}/v1/activity/current-window`, {
          headers, signal: AbortSignal.timeout(3000),
        });
        next = resp.ok ? "connected" : resp.status === 401 ? "unauthorized" : "disconnected";
      } catch { next = "disconnected"; }
      setConnection(next);
      if (next === "connected") {
        vscode.window.showInformationMessage(tr("connect.success", port));
      } else if (next === "unauthorized") {
        vscode.window.showWarningMessage(tr("connect.unauthorized", tokenPath()));
      } else {
        vscode.window.showWarningMessage(tr("connect.failure"));
      }
    }),

    vscode.commands.registerCommand("neuroskill.showBrainStatus", async () => {
      if (!daemonClient) return;
      try {
        const [flow, fatigue, streak] = await Promise.allSettled([
          daemonClient.post<any>("/brain/flow-state", { windowSecs: 300 }),
          daemonClient.get<any>("/brain/fatigue"),
          daemonClient.post<any>("/brain/streak", { minDeepWorkMins: 60 }),
        ]);
        const f = flow.status === "fulfilled" ? flow.value : null;
        const a = fatigue.status === "fulfilled" ? fatigue.value : null;
        const s = streak.status === "fulfilled" ? streak.value : null;
        const lines: string[] = [];
        if (f?.in_flow) lines.push(tr("status.inFlow", Math.floor(f.duration_secs / 60)));
        else if (f) lines.push(tr("status.focus", f.score?.toFixed(0) ?? "?"));
        if (a?.fatigued) lines.push(tr("status.fatigued", a.suggestion ?? ""));
        else lines.push(tr("status.energyStable"));
        if (s?.current_streak_days > 0) lines.push(tr("status.streak", s.current_streak_days));
        lines.push(tr("status.today", s?.today_deep_mins ?? 0));
        const aiRatio = aiTracker?.getOverallAIRatio() ?? 0;
        if (aiRatio > 0.01) lines.push(tr("status.humanAi", ((1 - aiRatio) * 100).toFixed(0), (aiRatio * 100).toFixed(0)));
        await showResult(tr("status.title"), lines);
      } catch (err) {
        log.error("brain status fetch failed", err);
        vscode.window.showWarningMessage(tr("report.statusFailed"));
      }
    }),

    vscode.commands.registerCommand("neuroskill.showReport", async () => {
      if (!daemonClient) return;
      const _d = new Date(); _d.setHours(0, 0, 0, 0);
      const todayStart = Math.floor(_d.getTime() / 1000);
      try {
        const report = await daemonClient.post<any>("/brain/daily-report", { dayStart: todayStart });
        if (!report?.periods?.length) {
          await showResult(tr("report.title"), [tr("report.empty")]);
          return;
        }
        const lines: string[] = report.periods.map((p: any) =>
          tr("report.line", p.period, p.avg_focus?.toFixed(0) ?? "?", p.files_touched, p.churn),
        );
        lines.push(tr("report.bestPeriod", report.best_period, report.productivity_score?.toFixed(0)));
        await showResult(tr("report.title"), lines);
      } catch (err) {
        log.error("daily report fetch failed", err);
        vscode.window.showWarningMessage(tr("report.fetchFailed"));
      }
    }),

    vscode.commands.registerCommand("neuroskill.amIStuck", async () => {
      if (!daemonClient) return;
      try {
        const result = await daemonClient.post<any>("/brain/struggle-predict", { windowSecs: 600 });
        if (result?.struggling) {
          await showResult(tr("stuck.title"), [tr("stuck.warning", result.score?.toFixed(0), result.suggestion)], true);
        } else {
          await showResult(tr("stuck.title"), [tr("stuck.fine", result?.score?.toFixed(0) ?? 0)]);
        }
      } catch (err) {
        log.error("struggle check failed", err);
        vscode.window.showWarningMessage(tr("stuck.checkFailed"));
      }
    }),

    vscode.commands.registerCommand("neuroskill.bestTimeToCode", async () => {
      if (!daemonClient) return;
      const weekAgo = Math.floor(Date.now() / 1000) - 7 * 86400;
      try {
        const result = await daemonClient.post<any>("/brain/optimal-hours", { since: weekAgo, topN: 3 });
        const best = (result?.best_hours ?? []).map((h: number) => `${h}:00`).join(", ");
        const worst = (result?.worst_hours ?? []).map((h: number) => `${h}:00`).join(", ");
        const noData = tr("best.notEnoughData");
        await showResult(tr("best.title"), [tr("best.message", best || noData, worst || "n/a")]);
      } catch (err) {
        log.error("optimal hours fetch failed", err);
        vscode.window.showWarningMessage(tr("best.fetchFailed"));
      }
    }),

    vscode.commands.registerCommand("neuroskill.analyzeFile", async () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!daemonClient || !doc || doc.uri.scheme !== "file") {
        await showResult(tr("analyze.titleNone"), [tr("sidebar.file.noFile")]);
        return;
      }
      const since = Math.floor(Date.now() / 1000) - FILE_WINDOW_DAYS * 86_400;
      const s = await daemonClient.post<FileStats>("/brain/file-stats", { path: doc.uri.fsPath, since });
      const name = doc.uri.fsPath.split(/[\\/]/).pop() ?? doc.uri.fsPath;
      const title = tr("analyze.title", name, FILE_WINDOW_DAYS);
      if (!s || s.sessions === 0) {
        await showResult(title, [tr("sidebar.file.none", FILE_WINDOW_DAYS)]);
        return;
      }
      const lines = [tr("sidebar.file.time", formatDuration(s.total_secs), s.sessions)];
      if (s.avg_focus != null && s.overall_focus != null) {
        const d = s.avg_focus - s.overall_focus;
        lines.push(tr("sidebar.file.focus", s.avg_focus.toFixed(0), s.overall_focus.toFixed(0), `${d >= 0 ? "+" : ""}${d.toFixed(0)}`));
      } else if (s.avg_focus != null) {
        lines.push(tr("sidebar.file.focusNoAvg", s.avg_focus.toFixed(0)));
      } else {
        lines.push(tr("sidebar.file.noEeg"));
      }
      if (s.avg_mood != null) lines.push(tr("analyze.mood", s.avg_mood.toFixed(0)));
      lines.push(tr("sidebar.file.edits", s.lines_added, s.lines_removed, s.undos));
      if (s.ai_shown + s.ai_accepted > 0) lines.push(tr("sidebar.file.ai", s.ai_accepted, Math.max(s.ai_shown, s.ai_accepted)));
      for (const d of s.by_day) {
        const date = new Date(d.day_start * 1000).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
        lines.push(d.avg_focus == null
          ? tr("sidebar.file.dayNoFocus", date, formatDuration(d.secs))
          : tr("sidebar.file.day", date, formatDuration(d.secs), d.avg_focus.toFixed(0)));
      }
      if (s.last_seen) lines.push(tr("analyze.lastSeen", new Date(s.last_seen * 1000).toLocaleString()));
      await showResult(title, lines);
    }),

    vscode.commands.registerCommand("neuroskill.showFilesNeedingReview", () => {
      codeLensProvider?.showFilesNeedingReview();
    }),

    vscode.commands.registerCommand("neuroskill.toggleFlowShield", () => {
      brainMonitor?.getFlowShield()?.toggle();
    }),

    vscode.commands.registerCommand("neuroskill.takeBreak", () => {
      brainMonitor?.getBreakCoach()?.takeBreak();
    }),

    vscode.commands.registerCommand("neuroskill.togglePause", async () => {
      await pauseState?.toggle();
    }),

    vscode.commands.registerCommand("neuroskill.pauseTracking", async () => {
      const choice = await vscode.window.showQuickPick(
        [
          { label: tr("pause.30m"), durationMs: 30 * 60_000 },
          { label: tr("pause.1h"), durationMs: 60 * 60_000 },
          { label: tr("pause.4h"), durationMs: 4 * 60 * 60_000 },
          { label: tr("pause.untilTomorrow"), durationMs: 24 * 60 * 60_000 },
        ],
        { placeHolder: tr("pause.placeholder") },
      );
      if (choice) await pauseState?.pause(choice.durationMs);
    }),

    vscode.commands.registerCommand("neuroskill.resumeTracking", async () => {
      await pauseState?.resume();
    }),

    vscode.commands.registerCommand("neuroskill.showOutput", () => {
      getOutputChannel().show(true);
    }),

    vscode.commands.registerCommand("neuroskill.openValidationSettings", async () => {
      await validation?.openSettings();
    }),

    vscode.commands.registerCommand("neuroskill.checkValidationPrompt", async () => {
      await validation?.tick();
    }),
  );

  // ── Pause state (must come before things that check it) ──────────────
  pauseState = new PauseState(context);
  context.subscriptions.push(pauseState);
  // Trigger an immediate brain monitor refresh on pause/resume so the status
  // bar reflects state without waiting for the next 30s tick.
  context.subscriptions.push(
    pauseState.onChange(() => brainMonitor?.refresh()),
  );

  // ── Shared daemon client ──────────────────────────────────────────────
  daemonClient = new DaemonClient(config, cachedToken);
  daemonClient.onUnauthorized = () => setConnection("unauthorized");

  // ── Human vs AI tracker ───────────────────────────────────────────────
  aiTracker = new AIActivityTracker();
  context.subscriptions.push(aiTracker);

  // ── Connection status indicator (right side) ──────────────────────────
  connectionItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
  connectionItem.command = "neuroskill.reconnect";
  connectionItem.show();
  context.subscriptions.push(connectionItem);
  updateConnectionStatus();

  // ── Sidebar brain panel ────────────────────────────────────────────────
  sidebarProvider = new SidebarProvider(context.extensionUri, context.globalState);
  if (pauseState) sidebarProvider.setPauseState(pauseState);
  sidebarProvider.setClient(daemonClient);
  sidebarProvider.setAITracker(aiTracker);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarProvider.viewType, sidebarProvider),
  );

  // ── Chat (secondary side bar, on the right) ───────────────────────────
  const chat = new ChatViewProvider(context.extensionUri, daemonClient, context.globalState, context.workspaceState);
  context.subscriptions.push(
    chat,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chat, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("neuroskill.openChat", () =>
      vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`),
    ),
    vscode.commands.registerCommand("neuroskill.newChat", () => chat.newChat()),
    vscode.commands.registerCommand("neuroskill.chat.history", () => chat.showHistory()),
    vscode.commands.registerCommand("neuroskill.chat.compact", () => chat.compact()),
    // Focus the chat with the selection attached, to type a question about it.
    vscode.commands.registerCommand("neuroskill.askAboutSelection", () => chat.focusWithContext()),
    vscode.commands.registerCommand("neuroskill.chat.explain", () => chat.act("explain")),
    vscode.commands.registerCommand("neuroskill.chat.fix", () => chat.act("fix")),
    vscode.commands.registerCommand("neuroskill.chat.tests", () => chat.act("tests")),
    vscode.commands.registerCommand("neuroskill.chat.docs", () => chat.act("docs")),
    vscode.commands.registerCommand(
      "neuroskill.chat.fixDiagnostic",
      async (uri: vscode.Uri, range: vscode.Range, message: string) => {
        const doc = await vscode.workspace.openTextDocument(uri);
        await chat.ask(diagnosticPrompt(doc, range, message));
      },
    ),
    vscode.languages.registerCodeActionsProvider({ scheme: "file" }, new FixWithChat(), {
      providedCodeActionKinds: FixWithChat.kinds,
    }),
    // Ghost text from the same local model, as you type.
    vscode.languages.registerInlineCompletionItemProvider({ pattern: "**" }, new NeuroSkillCompletions(daemonClient)),
    learnOnSave(daemonClient),
  );

  // ── Event collector ───────────────────────────────────────────────────
  collector = new EventCollector(config);
  collector.setAITracker(aiTracker);
  collector.setPauseState(pauseState);
  collector.setExcludePatterns(config.excludePaths);
  collector.setOnCommit((message) => {
    // When a commit is detected, record it with focus score for the sidebar.
    if (sidebarProvider && daemonClient) {
      const isAI = aiTracker?.isCommitAIAssisted() ?? false;
      daemonClient.post<any>("/brain/flow-state", { windowSecs: 60 }).then((flow) => {
        const score = flow?.score ?? 0;
        sidebarProvider!.recordCommit(message, score, isAI ? "ai" : "human");
      }).catch(() => {
        sidebarProvider!.recordCommit(message, 0, isAI ? "ai" : "human");
      });
    }
  });
  collector.start();
  context.subscriptions.push(collector);

  // ── Brain state monitor (left side status bar + features 2,3,4,7) ────
  brainMonitor = new BrainMonitor(config, daemonClient, pauseState);
  brainMonitor.start();
  context.subscriptions.push(brainMonitor);

  // ── CodeLens provider (Feature 1) ─────────────────────────────────────
  if (config.focusCodeLens) {
    codeLensProvider = new FocusCodeLensProvider(daemonClient, aiTracker);
    context.subscriptions.push(
      vscode.languages.registerCodeLensProvider({ scheme: "file" }, codeLensProvider),
      codeLensProvider,
    );
  }

  // ── Flush timer ───────────────────────────────────────────────────────
  flushTimer = setInterval(() => flush(config), config.batchIntervalMs);
  context.subscriptions.push({ dispose: () => clearInterval(flushTimer) });

  // ── Validation prompt scheduler (KSS / TLX-fallback / PVT-nudge) ──────
  validation = new ValidationManager(daemonClient);
  validation.start();
  context.subscriptions.push(validation);

  // ── Config watcher ────────────────────────────────────────────────────
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("neuroskill")) {
        const newConfig = getConfig();
        if (!newConfig.enabled) deactivate();
        if (e.affectsConfiguration("neuroskill.excludePaths")) {
          collector?.setExcludePatterns(newConfig.excludePaths);
        }
      }
    }),
  );

  // ── Initial connection check ──────────────────────────────────────────
  vscode.commands.executeCommand("neuroskill.reconnect");

  // Send initial file_focus
  if (vscode.window.activeTextEditor) {
    const doc = vscode.window.activeTextEditor.document;
    collector.drain();
    sendBatch(config, [{ type: "file_focus", path: doc.uri.fsPath, language: doc.languageId }]);
  }
}

async function flush(config: Config): Promise<void> {
  if (!collector) return;
  if (pauseState?.isPaused()) {
    collector.drain(); // discard while paused
    return;
  }
  collector.reportDwell();
  const events = collector.drain();
  if (events.length === 0) return;
  await sendBatch(config, events);
}

async function sendBatch(config: Config, events: VscodeEvent[]): Promise<void> {
  const url = getDaemonUrl(config, await discoverDaemonPort(config));
  const post = (token: string | undefined) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(events),
      signal: AbortSignal.timeout(3000),
    });
  try {
    if (!cachedToken) cachedToken = readAuthToken();
    let resp = await post(cachedToken);
    if (resp.status === 401) {
      // The app writes a new token when it starts; pick it up and try once more.
      const fresh = readAuthToken();
      if (fresh && fresh !== cachedToken) {
        cachedToken = fresh;
        daemonClient?.setToken(fresh);
        resp = await post(fresh);
      }
    }
    if (resp.ok) {
      eventsSent += events.length;
      setConnection("connected");
      updateConnectionStatus();
      return;
    }
    // Refused or failed: keep the events for the next flush.
    collector?.requeue(events);
    setConnection(resp.status === 401 ? "unauthorized" : "disconnected");
  } catch {
    collector?.requeue(events);
    setConnection("disconnected");
  }
}

export function deactivate(): void {
  if (flushTimer) { clearInterval(flushTimer); flushTimer = undefined; }
  if (collector) {
    const events = collector.drain();
    if (events.length > 0) sendBatch(getConfig(), events);
    collector.dispose();
    collector = undefined;
  }
  if (brainMonitor) { brainMonitor.dispose(); brainMonitor = undefined; }
  if (sidebarProvider) { sidebarProvider.dispose(); sidebarProvider = undefined; }
  if (connectionItem) { connectionItem.dispose(); connectionItem = undefined; }
  if (aiTracker) { aiTracker.dispose(); aiTracker = undefined; }
  if (codeLensProvider) { codeLensProvider.dispose(); codeLensProvider = undefined; }
  if (pauseState) { pauseState.dispose(); pauseState = undefined; }
  if (validation) { validation.dispose(); validation = undefined; }
  disposeOutput();
}
