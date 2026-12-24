import * as vscode from "vscode";
import type { DaemonClient } from "../daemon-client";
import { tr } from "../l10n";
import { ChatAgent, type AgentEvents, type AgentOptions } from "./agent";
import { ChangeTracker } from "./edits";
import {
  type Attachment,
  EditorContext,
  SELECTION_ACTIONS,
  attachmentBudget,
  attachmentPrompt,
  openReference,
  type SelectionAction,
} from "./editor";
import { highlight, languageOf } from "./highlight";
import { renderMarkdown } from "./markdown";
import {
  type Session,
  type SentChip,
  SessionStore,
  type ViewItem,
  branchOf,
  emptySession,
  titleOf,
} from "./sessions";
import { PrepClock, type ModelProgress } from "./model";

/** The LLM as the app reports it (GET /llm/server/status). */
interface LlmStatus {
  status?: string;
  model_name?: string;
  start_error?: string | null;
}

const escapeHtml = (s: unknown): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Strings the page shows, in the user's language. */
function pageStrings(): Record<string, string> {
  const keys = [
    "chat.placeholder", "chat.send", "chat.stop", "chat.new", "chat.allow", "chat.deny",
    "chat.denied", "chat.allowed", "chat.thinking", "chat.empty", "chat.tool.running", "chat.tool.done",
    "chat.startModel", "chat.you", "chat.code.copy", "chat.code.insert", "chat.code.insertTitle",
    "chat.code.copied", "chat.ctx.add", "chat.ctx.remove", "chat.edits.keep", "chat.edits.undo",
    "chat.edits.keepAll", "chat.edits.undoAll", "chat.edits.diff", "chat.edits.bar", "chat.status.localTip",
    "chat.ctx.addContext", "chat.ctx.unpin",
    "chat.session.history", "chat.session.edit", "chat.session.retry", "chat.session.branch", "chat.session.branchOf",
    "chat.session.summarized", "chat.session.usage", "chat.session.compact",
  ];
  return Object.fromEntries(keys.map((k) => [k, tr(k)]));
}

/**
 * The chat, in the secondary side bar (on the right, like Copilot's): the
 * NeuroSkill app's local model, with tools to read the workspace and — with
 * the user's approval — edit it and run commands.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = "neuroskill.chat";

  private _view?: vscode.WebviewView;
  private _agent?: ChatAgent;
  private _approvals = new Map<string, (ok: boolean) => void>();
  private _statusTimer?: NodeJS.Timeout;
  /** The editor the chat follows, attached to each question unless turned off. */
  private readonly _editor = new EditorContext(() => this._postContext());
  /** The chat's edits waiting in the editor (kept or undone there, or here). */
  readonly changes = new ChangeTracker();
  private readonly _changesSub = vscode.Disposable.from(
    this.changes.onDidChange(() => this._postChanges()),
    this.changes.registerCommands(),
  );
  private _attach = true;
  /** Added with "+ Add context": files, a pinned selection, problems. */
  private _pinned: Attachment[] = [];
  /** The conversations, kept per workspace; the one shown. */
  private readonly _store: SessionStore;
  private _session?: Session;
  /** The model's context in tokens, as the app last said. */
  private _nCtx?: number;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _client: DaemonClient,
    private readonly _memento?: vscode.Memento,
    workspaceState?: vscode.Memento,
  ) {
    this._store = new SessionStore(workspaceState ?? new MemoryMemento());
  }

  private _newAgent(): ChatAgent {
    // `review` (as Copilot): edits go in the editor to keep or undo; `ask`: approved first.
    const review = vscode.workspace.getConfiguration("neuroskill.chat").get<string>("edits", "review") !== "ask";
    const agent = new ChatAgent(this._client, vscode.workspace.workspaceFolders?.[0]?.uri, review ? this.changes : undefined);
    agent.load(this._current().messages);
    return agent;
  }

  /** The session shown: the last one this workspace had open, else a new one. */
  private _current(): Session {
    if (!this._session) {
      const id = this._store.currentId;
      this._session = (id && this._store.get(id)) || emptySession();
    }
    return this._session;
  }

  /** Keeps the session as the agent has it (its messages, without the system prompt). */
  private async _saveSession(): Promise<void> {
    const s = this._current();
    if (this._agent) s.messages = this._agent.messages.filter((m) => m.role !== "system").map((m) => ({ ...m }));
    await this._store.save(s);
    if (s.view.length) await this._store.setCurrent(s.id);
  }

  private _agentOptions(): AgentOptions {
    const cfg = vscode.workspace.getConfiguration("neuroskill.chat");
    return {
      model: cfg.get<string>("model", "").trim(),
      maxRounds: cfg.get<number>("maxRounds", 8),
      maxTokens: cfg.get<number>("maxTokens", 1024),
      temperature: cfg.get<number>("temperature", 0.2),
      instructions: cfg.get<string>("instructions", ""),
      contextTokens: this._nCtx,
    };
  }

  /** The session again, as it was shown: on opening it, after a reload. */
  private _restore(): void {
    const s = this._current();
    const labels = { copy: tr("chat.code.copy"), insert: tr("chat.code.insert"), insertTitle: tr("chat.code.insertTitle") };
    const items = s.view.map((v, vi) => (v.kind === "assistant" ? { ...v, vi, ...renderMarkdown(v.text, labels) } : { ...v, vi }));
    this._post({ type: "restore", items, parent: s.parent ?? null });
    this._postUsage();
  }

  private _postUsage(): void {
    const agent = this._agent ?? this._newAgent();
    const u = agent.usage(this._agentOptions());
    this._post({ type: "usage", used: u.used, total: u.total, known: Boolean(this._nCtx) });
  }

  /** Shows session `id` (saving the one shown first). */
  async switchTo(id: string): Promise<void> {
    const next = this._store.get(id);
    if (!next) return;
    await this._leave();
    this._session = next;
    await this._store.setCurrent(id);
    this._restore();
  }

  /** Stops what the shown session is doing, and keeps it. */
  private async _leave(): Promise<void> {
    this._agent?.stop();
    for (const done of this._approvals.values()) done(false);
    this._approvals.clear();
    await this._saveSession();
    this._agent = undefined;
  }

  /** Chat history: switch to a session, rename or delete one, or start a new one. */
  async showHistory(): Promise<void> {
    type Item = vscode.QuickPickItem & { id?: string; isNew?: boolean };
    const rename: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("edit"), tooltip: tr("chat.session.rename") };
    const del: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("trash"), tooltip: tr("chat.session.delete") };
    const qp = vscode.window.createQuickPick<Item>();
    qp.placeholder = tr("chat.session.pick");
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    const fill = () => {
      const current = this._current().id;
      const items: Item[] = [{ label: `$(add) ${tr("chat.new")}`, isNew: true, alwaysShow: true }];
      let group = "";
      for (const m of this._store.list()) {
        const g = dayGroup(m.updated);
        if (g !== group) items.push({ label: g, kind: vscode.QuickPickItemKind.Separator });
        group = g;
        items.push({
          id: m.id,
          label: `${m.id === current ? "$(comment-discussion) " : ""}${m.parent ? "$(git-branch) " : ""}${m.title || "…"}`,
          description: `${tr("chat.session.turns", m.turns)} · ${timeOf(m.updated)}`,
          detail: m.parent ? tr("chat.session.branchOf", m.parent.title) : undefined,
          buttons: [rename, del],
        });
      }
      qp.items = items;
    };
    fill();
    qp.onDidTriggerItemButton(async (e) => {
      const id = e.item.id;
      if (!id) return;
      if (e.button === del) {
        await this._store.delete(id);
        if (this._session?.id === id) {
          this._session = emptySession();
          this._agent = undefined;
          this._restore();
        }
      } else {
        const title = await vscode.window.showInputBox({ value: this._store.get(id)?.title ?? "", prompt: tr("chat.session.rename") });
        if (title?.trim()) {
          await this._store.rename(id, title.trim());
          if (this._session?.id === id) this._session.title = title.trim();
        }
        qp.show();
      }
      fill();
    });
    qp.onDidAccept(() => {
      const it = qp.selectedItems[0];
      qp.hide();
      if (it?.isNew) void this.newChat();
      else if (it?.id && it.id !== this._session?.id) void this.switchTo(it.id);
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  /** Summarizes all but the last question now, to free the context. */
  async compact(): Promise<void> {
    this._agent ??= this._newAgent();
    if (this._agent.busy) return;
    this._post({ type: "progress", text: tr("chat.session.compacting") });
    const done = await this._agent
      .compact({ ...noEvents, compressed: (i) => this._compressed(i) }, this._agentOptions(), 1)
      .catch(() => false);
    this._post({ type: "progressEnd" });
    if (!done) void vscode.window.setStatusBarMessage(tr("chat.session.nothingToCompact"), 3000);
    await this._saveSession();
    this._postUsage();
  }

  /**
   * Older messages became a summary: the items tied to them can no longer
   * be edited or branched from; a divider marks where; shown again.
   */
  private _compressed(info: { from: number; to: number; summary: string; count: number }): void {
    const s = this._current();
    const sys = this._agent?.messages[0]?.role === "system" ? 1 : 0;
    const f = info.from - sys;
    const t = info.to - sys;
    let firstKept = s.view.length;
    s.view.forEach((v, i) => {
      if (v.kind !== "user" || v.at === undefined) return;
      if (v.at < t) v.at = undefined;
      else {
        if (i < firstKept) firstKept = i;
        v.at = v.at - (t - f) + 2;
      }
    });
    // (one divider: an earlier one is folded into the new summary)
    const before = s.view.slice(0, firstKept).filter((v) => v.kind !== "summary");
    s.view = [...before, { kind: "summary", text: info.summary, count: info.count }, ...s.view.slice(firstKept)];
    this._restore();
  }

  /**
   * From the page: edit a question (a branch, with it in the box), retry an
   * answer (a branch, asked again), or branch after an answer.
   */
  private async _branch(vi: number, mode: string): Promise<void> {
    const s = this._current();
    const item = s.view[vi];
    if (!item || this._agent?.busy) return;
    const lastUser = (before: number) => {
      for (let i = before; i >= 0; i--) if (s.view[i].kind === "user") return i;
      return -1;
    };
    const summarized = () => void vscode.window.showInformationMessage(tr("chat.session.cannotBranch"));
    if (mode === "edit" || mode === "retry") {
      const ui = mode === "edit" ? vi : lastUser(vi);
      const u = s.view[ui];
      if (!u || u.kind !== "user") return;
      if (u.at === undefined) return summarized();
      const question = s.messages[u.at]?.content ?? u.text;
      const branch = branchOf(s, u.at, ui);
      await this._leave();
      this._session = branch;
      this._restore();
      if (mode === "edit") this._post({ type: "setInput", text: u.text });
      else await this._run(question, u.text, u.chips);
      return;
    }
    // After an answer: up to the next question (or the end).
    const next = s.view.findIndex((v, i) => i > vi && v.kind === "user");
    const upTo = next < 0 ? s.messages.length : (s.view[next] as { at?: number }).at;
    if (upTo === undefined) return summarized();
    const branch = branchOf(s, upTo, next < 0 ? s.view.length : next);
    await this._leave();
    this._session = branch;
    await this._saveSession();
    this._restore();
    this._post({ type: "focusInput" });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this._view = view;
    view.webview.html = this._page();
    view.webview.options = { enableScripts: true, localResourceRoots: [this._extensionUri] };
    view.webview.onDidReceiveMessage((m: { type: string; text?: string; id?: string; ok?: boolean; path?: string; line?: number }) => {
      if (m.type === "send" && m.text?.trim()) void this.send(m.text.trim());
      else if (m.type === "copy" && m.text !== undefined) void vscode.env.clipboard.writeText(m.text);
      else if (m.type === "insert" && m.text !== undefined) void this._editor.insert(m.text);
      else if (m.type === "open" && m.path) void openReference(m.path, m.line);
      else if (m.type === "checkLinks" && Array.isArray((m as { paths?: unknown }).paths)) {
        void this._checkLinks((m as unknown as { id: string; paths: string[] }).id, (m as unknown as { paths: string[] }).paths);
      }
      else if (m.type === "openUri" && m.path) {
        const at = m.line ? new vscode.Position(m.line - 1, 0) : undefined;
        void vscode.window.showTextDocument(vscode.Uri.parse(m.path), at ? { selection: new vscode.Range(at, at) } : {});
      }
      else if (m.type === "openUrl" && m.path && /^(https?:|mailto:)/i.test(m.path)) void vscode.env.openExternal(vscode.Uri.parse(m.path));
      else if (m.type === "keepAll") void this.changes.keepAll();
      else if (m.type === "undoAll") void this.changes.undoAll();
      else if (m.type === "keepFile" && m.path) void this.changes.keepFile(m.path);
      else if (m.type === "undoFile" && m.path) void this.changes.undoFile(m.path);
      else if (m.type === "diffFile" && m.path) void this.changes.showDiff(m.path);
      else if (m.type === "openFile" && m.path) void vscode.window.showTextDocument(vscode.Uri.parse(m.path));
      else if (m.type === "addContext") void this._addContext();
      else if (m.type === "unpin" && m.id) {
        this._pinned = this._pinned.filter((a) => a.id !== m.id);
        this._postContext();
      } else if (m.type === "attach") {
        this._attach = Boolean(m.ok);
        this._postContext();
      }
      else if (m.type === "stop") this._agent?.stop();
      else if (m.type === "new") void this.newChat();
      else if (m.type === "history") void this.showHistory();
      else if (m.type === "compact") void this.compact();
      else if (m.type === "parent") {
        const id = this._current().parent?.id;
        if (id && this._store.get(id)) void this.switchTo(id);
        else void vscode.window.setStatusBarMessage(tr("chat.session.parentGone"), 3000);
      } else if (m.type === "branch" && typeof (m as { vi?: unknown }).vi === "number") {
        void this._branch((m as unknown as { vi: number }).vi, m.text ?? "branch");
      }
      else if (m.type === "approve" && m.id) {
        this._approvals.get(m.id)?.(Boolean(m.ok));
        this._approvals.delete(m.id);
      } else if (m.type === "startModel") void this._startModel();
      else if (m.type === "ready") {
        void this._refreshStatus();
        this._postContext();
        this._postChanges();
        this._restore();
      }
    });
    this._statusTimer = setInterval(() => void this._refreshStatus(), 5_000);
    view.onDidDispose(() => {
      if (this._statusTimer) clearInterval(this._statusTimer);
      this._view = undefined;
    });
  }

  dispose(): void {
    if (this._statusTimer) clearInterval(this._statusTimer);
    this._agent?.stop();
    this._editor.dispose();
    this._changesSub.dispose();
    this.changes.dispose();
  }

  private _postChanges(): void {
    this._post({ type: "changes", files: this.changes.pending() });
  }

  /** Focus the chat with the editor attached, for the user to type a question about it. */
  async focusWithContext(): Promise<void> {
    this._attach = true;
    await vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`);
    this._postContext();
    this._post({ type: "focusInput" });
  }

  /** Explain / fix / test / document the selection (from the editor's menu). */
  async act(action: SelectionAction): Promise<void> {
    this._attach = true;
    await this.ask(tr(SELECTION_ACTIONS[action]));
  }

  private _postContext(): void {
    const snap = this._editor.snapshot();
    const chip = (a: { kind?: string; uri: string; rel: string; from?: number; to?: number; id?: string }) => ({
      id: a.id,
      kind: a.kind ?? (a.from ? "selection" : "file"),
      uri: a.uri,
      name: a.rel.split("/").pop() ?? a.rel,
      rel: a.rel,
      lines: a.from ? (a.from === a.to ? `${a.from}` : `${a.from}–${a.to}`) : "",
    });
    this._post({
      type: "context",
      current: snap ? chip(snap) : null,
      on: this._attach && Boolean(snap),
      pinned: this._pinned.map(chip),
    });
  }

  /**
   * The files an answer names: each found (as written, or by its name
   * anywhere in the workspace) or not — the page unlinks what is not there.
   */
  private async _checkLinks(id: string, paths: string[]): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    const found: Record<string, string | null> = {};
    for (const p of [...new Set(paths)].slice(0, 40)) {
      found[p] = root ? await resolveFile(root, p) : null;
    }
    this._post({ type: "links", id, found });
  }

  /** "+ Add context": files, open editors, the selection, problems. */
  private async _addContext(): Promise<void> {
    type Pick = vscode.QuickPickItem & { add?: () => Promise<Attachment[]> };
    const items: Pick[] = [];
    const newId = () => Math.random().toString(36).slice(2);
    const fileOf = (uri: vscode.Uri): Attachment => ({ id: newId(), kind: "file", uri: uri.toString(), rel: vscode.workspace.asRelativePath(uri) });
    items.push({
      label: `$(search) ${tr("chat.ctx.pick.files")}`,
      description: tr("chat.ctx.pick.filesHint"),
      add: async () => {
        const found = await vscode.workspace.findFiles("**/*", "{**/node_modules/**,**/target/**,**/.git/**,**/out/**,**/dist/**}", 5000);
        const chosen = await vscode.window.showQuickPick(
          found
            .map((u) => ({ label: u.path.split("/").pop() ?? "", description: vscode.workspace.asRelativePath(u), uri: u }))
            .sort((a, b) => a.description.localeCompare(b.description)),
          { canPickMany: true, matchOnDescription: true, placeHolder: tr("chat.ctx.pick.filePlaceholder") },
        );
        return (chosen ?? []).map((c) => fileOf(c.uri));
      },
    });
    const ed = this._editor.editor;
    const snap = this._editor.snapshot();
    if (snap?.from && snap.text) {
      items.push({
        label: `$(selection) ${tr("chat.ctx.pick.selection")}`,
        description: snap.label,
        add: async () => [{ id: newId(), kind: "selection", uri: snap.uri, rel: snap.rel, from: snap.from, to: snap.to, text: snap.text, lang: snap.lang }],
      });
    }
    if (ed && vscode.languages.getDiagnostics(ed.document.uri).length) {
      const rel = vscode.workspace.asRelativePath(ed.document.uri);
      items.push({
        label: `$(warning) ${tr("chat.ctx.pick.problems", rel.split("/").pop() ?? rel)}`,
        description: String(vscode.languages.getDiagnostics(ed.document.uri).length),
        add: async () => [{ id: newId(), kind: "problems", uri: ed.document.uri.toString(), rel }],
      });
    }
    const open = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .map((t) => (t.input instanceof vscode.TabInputText ? t.input.uri : undefined))
      .filter((u): u is vscode.Uri => Boolean(u) && u!.scheme === "file");
    if (open.length) items.push({ label: tr("chat.ctx.pick.openEditors"), kind: vscode.QuickPickItemKind.Separator });
    for (const u of [...new Map(open.map((u) => [u.toString(), u])).values()]) {
      items.push({ label: `$(file) ${u.path.split("/").pop()}`, description: vscode.workspace.asRelativePath(u), add: async () => [fileOf(u)] });
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: tr("chat.ctx.pick.placeholder"), matchOnDescription: true });
    const added = (await pick?.add?.()) ?? [];
    for (const a of added) {
      // Once each: a file already attached is not attached twice.
      if (!this._pinned.some((p) => p.kind === a.kind && p.uri === a.uri && p.from === a.from)) this._pinned.push(a);
    }
    this._postContext();
    this._post({ type: "focusInput" });
  }

  /** A new conversation (the one shown is kept, in the history). */
  async newChat(): Promise<void> {
    await this._leave();
    this._session = emptySession();
    await this._store.setCurrent(undefined);
    this._post({ type: "clear" });
    this._post({ type: "restore", items: [], parent: null });
    this._postUsage();
  }

  /** Put `text` in the chat as if typed (for commands like "Ask about selection"). */
  async ask(text: string): Promise<void> {
    await vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`);
    await this.send(text);
  }

  async send(text: string): Promise<void> {
    if (this._agent?.busy) return;
    // The editor rides along with the question, as Copilot's does.
    // Small talk goes without the editor (a small model takes the file for
    // the question: "hey" got a review of the open file).
    const small = isSmallTalk(text);
    const snap = this._attach && !small ? this._editor.snapshot() : undefined;
    // What goes with it: the editor (unless off), then what was added.
    const pinned = this._pinned;
    this._pinned = [];
    const budget = attachmentBudget();
    const parts = snap ? [snap.prompt] : [];
    const around = snap ? await this._editor.around().catch(() => undefined) : undefined;
    if (around) parts.push(around);
    for (const a of pinned) parts.push(await attachmentPrompt(a, budget).catch(() => ""));
    const chips = [
      ...(snap ? [{ kind: snap.from ? "selection" : "file", uri: snap.uri, rel: snap.rel, line: snap.from, to: snap.to }] : []),
      ...pinned.map((a) => ({ kind: a.kind, uri: a.uri, rel: a.rel, line: a.from, to: a.to })),
    ].map((c) => ({ ...c, name: c.rel.split("/").pop() ?? c.rel }));
    this._postContext();
    const attached = parts.filter(Boolean);
    const question = attached.length ? `${text}\n\n${tr("chat.ctx.reference")}\n${attached.join("\n\n")}` : text;
    await this._run(question, text, chips);
  }

  /** Asks `question` (the text with its context) in the session shown, recording it. */
  private async _run(question: string, text: string, chips: SentChip[]): Promise<void> {
    this._agent ??= this._newAgent();
    if (this._agent.busy) return;
    const cfg = vscode.workspace.getConfiguration("neuroskill.chat");
    const session = this._current();
    if (!session.title) session.title = titleOf(text);
    // Where the question goes in the model's messages (for edit and retry).
    const at = this._agent.messages.filter((m) => m.role !== "system").length;
    session.view.push({ kind: "user", text, chips, at });
    this._post({ type: "user", text, chips, vi: session.view.length - 1 });
    this._post({ type: "busy", busy: true });
    /** Tools under way, recorded when they end. */
    const running = new Map<string, Extract<ViewItem, { kind: "tool" }>>();

    // Ask → answer: the app downloads and loads the model if it must, and
    // the stream says so; shown here with how long each step should take.
    const clock = new PrepClock(this._memento);
    let preparing = false;

    // Until the first words: what the model is doing, and for how long.
    let phase = tr("chat.phase.reading");
    let since = Date.now();
    const tick = () => this._post({ type: "progress", text: phase, sub: tr("chat.elapsed", Math.round((Date.now() - since) / 1000)) });
    tick();
    let ticker: NodeJS.Timeout | undefined = setInterval(tick, 1000);
    const waitFor = (label: string) => {
      phase = label;
      since = Date.now();
      if (!ticker) ticker = setInterval(tick, 1000);
      tick();
    };
    const quiet = () => {
      if (ticker) clearInterval(ticker);
      ticker = undefined;
      this._post({ type: "progressEnd" });
    };

    let open = false;
    let thinking = false;
    /** Each running tool's file (to colour what it read). */
    const toolPaths = new Map<string, string>();
    // The reply so far, rendered here and sent whole (at most every 60 ms).
    let reply = "";
    let renderTimer: NodeJS.Timeout | undefined;
    const labels = { copy: tr("chat.code.copy"), insert: tr("chat.code.insert"), insertTitle: tr("chat.code.insertTitle") };
    const render = () => {
      if (renderTimer) clearTimeout(renderTimer);
      renderTimer = undefined;
      this._post({ type: "render", ...renderMarkdown(reply, labels) });
    };
    const events: AgentEvents = {
      prep: (p) => {
        if (ticker) clearInterval(ticker);
        ticker = undefined;
        if (!preparing) {
          preparing = true;
          void this._refreshStatus();
        }
        this._showPrep(clock.update(p));
      },
      phase: (name) => {
        if (name !== "prefill") return;
        clock.loaded();
        if (preparing) {
          preparing = false;
          void this._refreshStatus();
        }
        waitFor(tr("chat.phase.reading"));
      },
      delta: (t) => {
        if (!open) {
          quiet();
          this._post({ type: "assistantStart" });
          open = true;
          reply = "";
        }
        reply += t;
        renderTimer ??= setTimeout(render, 60);
      },
      thinking: () => {
        if (!thinking && !open) {
          thinking = true;
          waitFor(tr("chat.phase.thinking"));
        }
      },
      messageEnd: () => {
        if (open) {
          render();
          if (reply.trim()) session.view.push({ kind: "assistant", text: reply });
          this._post({ type: "assistantEnd", vi: session.view.length - 1 });
        }
        open = false;
        thinking = false;
      },
      toolStart: (id, name, args, asks) => {
        quiet();
        toolPaths.set(id, argPath(args) ?? "");
        running.set(id, { kind: "tool", name, args: summarizeArgs(args, "path"), path: argPath(args), result: "", summary: "" });
        this._post({ type: "toolStart", id, name, args: summarizeArgs(args, "path"), path: argPath(args), asks });
      },
      toolEnd: (id, result) => {
        const shown = prettyResult(result);
        const text = shown.text.slice(0, 4000);
        // A file read (or written) shows coloured as its language.
        const lang = languageOf(toolPaths.get(id) ?? "");
        toolPaths.delete(id);
        const html = lang ? highlight(text, lang) : undefined;
        const item = running.get(id);
        running.delete(id);
        if (item) session.view.push({ ...item, result: text, html, summary: shown.summary });
        this._post({ type: "toolEnd", id, result: text, html, summary: shown.summary });
        // The model reads the result next.
        waitFor(tr("chat.phase.results"));
      },
      approve: (id, title, detail) =>
        new Promise<boolean>((resolve) => {
          if (cfg.get<boolean>("autoApprove", false)) return resolve(true);
          this._approvals.set(id, resolve);
          this._post({ type: "approve", id, title, detail });
        }),
      compressed: (info) => this._compressed(info),
    };
    try {
      await this._agent.send(question, events, this._agentOptions());
    } catch (err) {
      events.messageEnd();
      const why = err instanceof Error ? err.message : String(err);
      session.view.push({ kind: "error", text: why });
      this._post({ type: "error", text: why });
    } finally {
      quiet();
      this._post({ type: "busy", busy: false });
      // (the same session still shown: it may have been switched meanwhile)
      if (this._session === session) await this._saveSession();
      else await this._store.save(session);
      this._postUsage();
    }
  }

  /** The step getting the model ready is at, with a bar and the time left. */
  private _showPrep(p: ModelProgress): void {
    if (p.step === "download") {
      const sub = [
        tr("chat.prep.downloadSize", p.doneMb, p.totalMb),
        p.etaSecs !== undefined ? tr("chat.prep.left", formatSecs(p.etaSecs)) : tr("chat.prep.measuring"),
      ].join(" · ");
      this._post({ type: "progress", text: tr("chat.prep.download", p.model, Math.round(p.progress * 100)), sub, percent: p.progress * 100 });
    } else if (p.step === "load") {
      const sub = p.expectedSecs
        ? tr("chat.prep.loadExpected", p.elapsedSecs, p.expectedSecs)
        : tr("chat.elapsed", p.elapsedSecs);
      const percent = p.expectedSecs ? Math.min(95, (p.elapsedSecs / p.expectedSecs) * 100) : undefined;
      this._post({ type: "progress", text: tr("chat.prep.load", p.model), sub, percent });
    }
  }

  /** The model this chat uses (the app's code model, or the one named) and how it stands. */
  private async _refreshStatus(): Promise<void> {
    const model = vscode.workspace.getConfiguration("neuroskill.chat").get<string>("model", "").trim();
    const query = model ? `model=${encodeURIComponent(model)}&role=code` : "role=code";
    // (an app from before roles: its one model)
    const s =
      (await this._client.get<LlmStatus>(`/llm/role?${query}`)) ?? (await this._client.get<LlmStatus>("/llm/server/status"));
    const name = (s as { model?: string } | null)?.model || s?.model_name || "LLM";
    const nCtx = (s as { n_ctx?: number } | null)?.n_ctx;
    if (nCtx && nCtx !== this._nCtx) {
      this._nCtx = nCtx;
      this._postUsage();
    }
    let text: string;
    let ready = false;
    if (!s) text = tr("chat.status.offline");
    else if (s.status === "running") {
      ready = true;
      text = tr("chat.status.ready", name);
    } else if (s.status === "loading" || s.status === "starting") text = tr("chat.status.loading", name);
    else text = s.start_error ? tr("chat.status.error", s.start_error) : tr("chat.status.stopped");
    this._post({ type: "status", text, ready, canStart: Boolean(s) && !ready && s?.status !== "loading" && s?.status !== "starting" });
  }

  private async _startModel(): Promise<void> {
    this._post({ type: "status", text: tr("chat.status.loading", "LLM"), ready: false, canStart: false });
    await this._client.post<unknown>("/llm/ensure?role=code", {});
    await this._refreshStatus();
  }

  private _post(msg: Record<string, unknown>): void {
    void this._view?.webview.postMessage(msg);
  }

  private _page(): string {
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    const csp = ["default-src 'none'", "style-src 'unsafe-inline'", `script-src 'nonce-${nonce}'`].join("; ");
    return `<!DOCTYPE html>
<html lang="${escapeHtml(vscode.env.language)}"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>${CHAT_CSS}</style>
</head><body>
<header>
  <span id="lock" class="lock" role="img" hidden><svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M8 1a3.5 3.5 0 0 0-3.5 3.5V6H4a1.5 1.5 0 0 0-1.5 1.5v6A1.5 1.5 0 0 0 4 15h8a1.5 1.5 0 0 0 1.5-1.5v-6A1.5 1.5 0 0 0 12 6h-.5V4.5A3.5 3.5 0 0 0 8 1Zm2 5H6V4.5a2 2 0 1 1 4 0V6Z"/></svg></span>
  <span id="status" role="status" aria-live="polite"></span>
  <button id="start" class="small" hidden>${escapeHtml(tr("chat.startModel"))}</button>
  <button id="usage" class="ghost" hidden></button>
  <button id="history" class="ghost icon" title="${escapeHtml(tr("chat.session.history"))}" aria-label="${escapeHtml(tr("chat.session.history"))}"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 1.5A6.5 6.5 0 1 1 1.5 8H3a5 5 0 1 0 1.46-3.54L6 6H2V2l1.4 1.4A6.48 6.48 0 0 1 8 1.5Zm.75 3V7.7l2.4 1.4-.75 1.3L7.25 8.6V4.5h1.5Z"/></svg></button>
  <button id="new" class="small" title="${escapeHtml(tr("chat.new"))}" aria-label="${escapeHtml(tr("chat.new"))}">＋</button>
</header>
<div id="branchbar" hidden></div>
<main id="log" role="log" aria-live="polite"><p class="empty">${escapeHtml(tr("chat.empty"))}</p></main>
<form id="composer">
  <div id="changes" hidden></div>
  <div id="ctx" hidden></div>
  <textarea id="input" rows="3" placeholder="${escapeHtml(tr("chat.placeholder"))}" aria-label="${escapeHtml(tr("chat.placeholder"))}"></textarea>
  <div class="row"><button id="stop" type="button" class="small" hidden>${escapeHtml(tr("chat.stop"))}</button><button id="send" type="submit">${escapeHtml(tr("chat.send"))}</button></div>
</form>
<script nonce="${nonce}">const T = ${JSON.stringify(pageStrings())};${CHAT_SCRIPT}</script>
</body></html>`;
  }
}

/** A greeting or thanks, not a question about the code (any language's
 * short ones; long messages never count). */
export function isSmallTalk(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[!.?,\s]+$/g, "");
  if (t.length > 24) return false;
  return /^(hi|hey|hello|yo|hiya|howdy|thanks|thank you|thx|ty|ok|okay|cool|nice|great|good (morning|evening|afternoon|night)|bye|hallo|hola|salut|bonjour|merci|danke|gracias|привіт|привет|дякую|спасибо|こんにちは|ありがとう|안녕|你好|谢谢|שלום|תודה)( there| you| team)?$/u.test(t);
}

/** "45 s", "3 min", "1 h 10 min". */
function formatSecs(secs: number): string {
  if (secs < 60) return tr("chat.secs", Math.max(1, secs));
  const mins = Math.round(secs / 60);
  return mins < 60 ? tr("chat.mins", mins) : tr("chat.hm", Math.floor(mins / 60), mins % 60);
}

/** The file a tool call is about, if any (shown as a link that opens it). */
function argPath(raw: string): string | undefined {
  try {
    const p = (JSON.parse(raw) as Record<string, unknown>).path;
    if (typeof p !== "string" || !p || /[<>{}]/.test(p)) return undefined;
    // Shown relative to the workspace, as the tools take it.
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p;
  } catch {
    return undefined;
  }
}

/** A tool's result for the card: JSON laid out, and a one-line summary. */
function prettyResult(result: string): { text: string; summary: string } {
  const lines = (t: string) => t.split("\n").length;
  try {
    const v = JSON.parse(result) as unknown;
    const text = JSON.stringify(v, null, 2);
    const summary = Array.isArray(v)
      ? tr("chat.tool.items", v.length)
      : v && typeof v === "object"
        ? tr("chat.tool.fields", Object.keys(v).length)
        : tr("chat.tool.done");
    return { text, summary };
  } catch {
    const first = result.split("\n")[0].trim();
    return { text: result, summary: first.length > 70 ? `${first.slice(0, 70)}…` : first || tr("chat.tool.done") };
  }
}

/** No-op agent events, for a compaction outside a turn. */
const noEvents: AgentEvents = {
  delta: () => {},
  thinking: () => {},
  toolStart: () => {},
  toolEnd: () => {},
  approve: async () => false,
  messageEnd: () => {},
};

/** A Memento in memory (no workspace state: sessions last this window). */
class MemoryMemento implements vscode.Memento {
  private readonly _m = new Map<string, unknown>();
  keys(): readonly string[] {
    return [...this._m.keys()];
  }
  get<T>(key: string, fallback?: T): T | undefined {
    return (this._m.has(key) ? this._m.get(key) : fallback) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this._m.delete(key);
    else this._m.set(key, value);
  }
}

/** Today, Yesterday, This week, or the month. */
function dayGroup(t: number): string {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(new Date()) - day(new Date(t))) / 86_400_000);
  if (days <= 0) return tr("chat.session.today");
  if (days === 1) return tr("chat.session.yesterday");
  if (days < 7) return tr("chat.session.thisWeek");
  return new Date(t).toLocaleDateString(vscode.env.language, { month: "long", year: "numeric" });
}

const timeOf = (t: number) => {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString(vscode.env.language, { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString(vscode.env.language, { month: "short", day: "numeric" });
};

/** `rel` as a path in the workspace that exists (as given, else by its name); `null` if none. */
async function resolveFile(root: vscode.Uri, rel: string): Promise<string | null> {
  const uri = rel.startsWith("/") ? vscode.Uri.file(rel) : vscode.Uri.joinPath(root, rel);
  try {
    if ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.File) return vscode.workspace.asRelativePath(uri);
  } catch {
    // not there as written
  }
  const name = rel.replace(/^\.?\//, "");
  const hits = await vscode.workspace.findFiles(`**/${name}`, "{**/node_modules/**,**/target/**,**/.git/**}", 1);
  return hits.length ? vscode.workspace.asRelativePath(hits[0]) : null;
}

/** A tool call's arguments in one short line (without `skip`, shown apart). */
function summarizeArgs(raw: string, skip?: string): string {
  try {
    const a = JSON.parse(raw) as Record<string, unknown>;
    return Object.entries(a)
      .filter(([k]) => k !== skip)
      .map(([k, v]) => `${k}: ${typeof v === "string" ? (v.length > 60 ? `${v.slice(0, 60)}…` : v) : JSON.stringify(v)}`)
      .join(", ");
  } catch {
    return raw.slice(0, 120);
  }
}

const CHAT_CSS = `
* { box-sizing: border-box; }
body { margin: 0; padding: 0; display: flex; flex-direction: column; height: 100vh; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
header { display: flex; align-items: center; gap: 6px; padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.25)); font-size: 11px; color: var(--vscode-descriptionForeground); }
#status { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* (running: the lock says so, and what it means) */
.lock { display: inline-flex; align-items: center; color: var(--vscode-testing-iconPassed, #22c55e); cursor: help; flex-shrink: 0; }
.lock[hidden] { display: none; }
button.ghost { background: transparent; color: var(--vscode-descriptionForeground); border: none; padding: 1px 4px; border-radius: 4px; font-size: 11px; cursor: pointer; }
button.ghost:hover { background: rgba(127,127,127,.18); color: var(--vscode-foreground); }
button.ghost.icon { display: inline-flex; align-items: center; }
#usage.half { color: var(--vscode-editorWarning-foreground, #cca700); }
#usage.full { color: var(--vscode-errorForeground, #f14c4c); }
#usage[hidden], #branchbar[hidden] { display: none; }
#branchbar { font-size: 11px; padding: 3px 10px; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.3)); color: var(--vscode-descriptionForeground); }
#branchbar a { cursor: pointer; display: inline-flex; gap: 4px; align-items: center; color: var(--vscode-textLink-foreground, #3794ff); }
.msg { position: relative; }
.msg-acts { display: flex; gap: 2px; justify-content: flex-end; margin-top: 2px; opacity: 0; transition: opacity .12s; }
.msg:hover .msg-acts, .msg:focus-within .msg-acts { opacity: 1; }
.summary-note { font-size: 11px; color: var(--vscode-descriptionForeground); border-top: 1px dashed var(--vscode-panel-border, rgba(128,128,128,.4)); border-bottom: 1px dashed var(--vscode-panel-border, rgba(128,128,128,.4)); padding: 4px 2px; margin: 6px 0; }
.summary-note summary { cursor: pointer; }
.summary-note div { margin-top: 4px; line-height: 1.45; }
/* (a rule with display beats [hidden]: the empty bars stay hidden) */
#changes[hidden], #ctx[hidden] { display: none; }
main { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 10px; }
.empty { color: var(--vscode-descriptionForeground); text-align: center; margin-top: 30%; }
.msg { line-height: 1.5; overflow-wrap: anywhere; }
.msg.user { align-self: flex-end; max-width: 90%; background: var(--vscode-input-background, rgba(127,127,127,.12)); border-radius: 8px; padding: 6px 10px; white-space: pre-wrap; }
.msg.assistant p { margin: 0 0 6px; }
.msg pre { background: var(--vscode-textCodeBlock-background, rgba(127,127,127,.12)); padding: 8px; border-radius: 4px; overflow-x: auto; font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace); font-size: 12px; }
.msg code { font-family: var(--vscode-editor-font-family); font-size: 12px; background: var(--vscode-textCodeBlock-background, rgba(127,127,127,.12)); padding: 0 3px; border-radius: 3px; }
.msg pre code { background: none; padding: 0; }
.thinking { font-size: 11px; color: var(--vscode-descriptionForeground); font-style: italic; }
.tool { border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.3)); border-radius: 6px; padding: 6px 8px; font-size: 11px; }
.tool .name { font-family: var(--vscode-editor-font-family); font-weight: 600; }
.tool .args { color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
.tool details { margin-top: 4px; }
.tool pre { font-family: var(--vscode-editor-font-family, ui-monospace, Menlo, Consolas, monospace); max-height: 220px; overflow: auto; margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.tool summary { cursor: pointer; color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tool a.file { margin-right: 4px; }
.tool .ask { margin-top: 6px; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.tool.asking { border-color: var(--vscode-inputValidation-warningBorder, #b89500); }
.error { color: var(--vscode-errorForeground, #f14c4c); font-size: 12px; }
.progress { border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.3)); border-radius: 6px; padding: 8px 10px; font-size: 12px; }
.progress .sub { color: var(--vscode-descriptionForeground); font-size: 11px; margin-top: 2px; }
.progress .bar { height: 4px; border-radius: 2px; margin-top: 6px; background: var(--vscode-progressBar-background, #0e70c0); opacity: .9; transition: width .4s ease; }
.progress .track { background: rgba(127,127,127,.18); border-radius: 2px; margin-top: 6px; }
.progress .track .bar { margin-top: 0; }
.progress .spin { display: inline-block; width: 8px; height: 8px; margin-right: 6px; border-radius: 50%; background: var(--vscode-progressBar-background, #0e70c0); animation: pulse 1s ease-in-out infinite; }
@keyframes pulse { 0%,100% { opacity: .25 } 50% { opacity: 1 } }
.code { position: relative; margin: 6px 0; }
.code .bar { display: flex; justify-content: space-between; align-items: center; gap: 4px; margin-bottom: -2px; }
.code .bar .lang { font-size: 10px; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); }
.code .bar .acts { display: flex; gap: 4px; }
.code .bar button { padding: 1px 6px; font-size: 10px; }
.msg.assistant h3, .msg.assistant h4, .msg.assistant h5, .msg.assistant h6 { margin: 10px 0 4px; line-height: 1.3; }
.msg.assistant h3 { font-size: 1.15em; } .msg.assistant h4 { font-size: 1.05em; } .msg.assistant h5, .msg.assistant h6 { font-size: 1em; }
.msg.assistant ul, .msg.assistant ol { margin: 4px 0 6px; padding-left: 20px; }
.msg.assistant li { margin: 2px 0; }
.msg.assistant li > p { margin: 0 0 4px; }
.msg.assistant li.task { list-style: none; margin-left: -18px; }
.msg.assistant blockquote { margin: 6px 0; padding: 2px 10px; border-left: 3px solid var(--vscode-textBlockQuote-border, rgba(127,127,127,.5)); background: var(--vscode-textBlockQuote-background, transparent); color: var(--vscode-descriptionForeground); }
.msg.assistant hr { border: none; border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.3)); margin: 10px 0; }
.msg.assistant .table { overflow-x: auto; margin: 6px 0; }
.msg.assistant table { border-collapse: collapse; font-size: 12px; }
.msg.assistant th, .msg.assistant td { border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.3)); padding: 3px 8px; }
.msg.assistant th { background: rgba(127,127,127,.1); font-weight: 600; }
.msg.assistant del { opacity: .7; }
a.url { color: var(--vscode-textLink-foreground, #3794ff); cursor: pointer; text-decoration: none; }
a.url:hover { text-decoration: underline; }
/* Code colours: VS Code's Dark+ and Light+ (a webview cannot read the
   theme's own token colours); high contrast brighter still. */
body { --hl-k: #c586c0; --hl-kw: #569cd6; --hl-s: #ce9178; --hl-n: #b5cea8; --hl-c: #6a9955; --hl-t: #4ec9b0; --hl-f: #dcdcaa;
  --hl-m: #4fc1ff; --hl-cn: #4fc1ff; --hl-p: #9cdcfe; --hl-tag: #569cd6; --hl-attr: #9cdcfe; --hl-v: #9cdcfe; }
body.vscode-light { --hl-k: #af00db; --hl-kw: #0000ff; --hl-s: #a31515; --hl-n: #098658; --hl-c: #008000; --hl-t: #267f99; --hl-f: #795e26;
  --hl-m: #0070c1; --hl-cn: #0070c1; --hl-p: #001080; --hl-tag: #800000; --hl-attr: #e50000; --hl-v: #001080; }
body.vscode-high-contrast:not(.vscode-high-contrast-light) { --hl-k: #c586c0; --hl-kw: #569cd6; --hl-s: #ce9178; --hl-n: #b5cea8; --hl-c: #7ca668;
  --hl-t: #4ec9b0; --hl-f: #dcdcaa; --hl-m: #4fc1ff; --hl-cn: #4fc1ff; --hl-p: #d4d4d4; --hl-tag: #569cd6; --hl-attr: #9cdcfe; --hl-v: #d4d4d4; }
body.vscode-high-contrast-light { --hl-k: #b5200d; --hl-kw: #0f4a85; --hl-s: #0f4a85; --hl-n: #096d48; --hl-c: #515151; --hl-t: #185e73;
  --hl-f: #5e2cbc; --hl-m: #0f4a85; --hl-cn: #0f4a85; --hl-p: #001080; --hl-tag: #0f4a85; --hl-attr: #264f78; --hl-v: #001080; }
.tok-k { color: var(--hl-k); }
.tok-kw { color: var(--hl-kw); }
.tok-s { color: var(--hl-s); }
.tok-n { color: var(--hl-n); }
.tok-c { color: var(--hl-c); font-style: italic; }
.tok-t { color: var(--hl-t); }
.tok-f { color: var(--hl-f); }
.tok-m { color: var(--hl-m); }
.tok-cn { color: var(--hl-cn); }
.tok-p { color: var(--hl-p); }
.tok-tag { color: var(--hl-tag); }
.tok-attr { color: var(--hl-attr); }
.tok-v { color: var(--hl-v); }
.tok-add { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
.tok-del { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
a.file { color: var(--vscode-textLink-foreground, #3794ff); cursor: pointer; text-decoration: none; }
a.file:hover { text-decoration: underline; }
a.file code { color: var(--vscode-textLink-foreground, #3794ff); }
.sent-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; justify-content: flex-end; }
#changes { border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.3)); border-radius: 6px; padding: 6px 8px; display: flex; flex-direction: column; gap: 4px; font-size: 11px; }
#changes .chg-head { display: flex; align-items: center; gap: 6px; }
#changes .chg-title { flex: 1; font-weight: 600; }
#changes .chg-file { display: flex; align-items: center; gap: 6px; }
#changes .chg-file a.file { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#changes .chg-stat .add { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
#changes .chg-stat .del { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
#changes button { padding: 1px 6px; font-size: 10px; }
#ctx { display: flex; align-items: center; gap: 4px; font-size: 11px; min-height: 18px; }
#ctx { flex-wrap: wrap; gap: 4px; }
.chip { display: inline-flex; align-items: center; gap: 4px; max-width: 220px; padding: 1px 6px; border-radius: 4px; font-size: 11px; cursor: pointer;
  background: var(--vscode-badge-background, rgba(127,127,127,.18)); color: var(--vscode-badge-foreground, inherit); border: 1px solid transparent; }
.chip:hover { border-color: var(--vscode-focusBorder, #007fd4); }
.chip:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); }
.chip .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip .lines { opacity: .7; }
.chip.current { border-style: dashed; border-color: var(--vscode-panel-border, rgba(128,128,128,.4)); background: transparent; color: var(--vscode-foreground); }
.chip.off { opacity: .55; text-decoration: line-through; }
.chip.problems svg { color: var(--vscode-editorWarning-foreground, #cca700); }
.chip .x { margin-left: 2px; opacity: .7; padding: 0 2px; border-radius: 3px; }
.chip .x:hover { opacity: 1; background: rgba(127,127,127,.25); }
#ctx .add { padding: 1px 6px; font-size: 11px; background: transparent; color: var(--vscode-textLink-foreground, #3794ff); border: 1px dashed var(--vscode-panel-border, rgba(128,128,128,.4)); border-radius: 4px; }
#ctx .add:hover { background: rgba(127,127,127,.12); }
form { border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.25)); padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; }
textarea { width: 100%; resize: vertical; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, rgba(128,128,128,.35)); border-radius: 4px; padding: 6px; }
textarea:focus, button:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); }
.row { display: flex; justify-content: flex-end; gap: 6px; }
button { font: inherit; cursor: pointer; border: none; border-radius: 3px; padding: 4px 12px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button:hover { background: var(--vscode-button-hoverBackground); }
button:disabled { opacity: .5; cursor: default; }
button.small, button.secondary { padding: 2px 8px; font-size: 11px; color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); background: var(--vscode-button-secondaryBackground, rgba(127,127,127,.18)); }
`;

/** The page's script: the log, markdown (code fences, inline code, bold,
 *  paragraphs — escaped first), the composer and approval buttons. */
export const CHAT_SCRIPT = `
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const log = $("log"), input = $("input"), send = $("send"), stop = $("stop");
let current = null, thinkingEl = null;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function add(cls, html) {
  log.querySelector(".empty")?.remove();
  const el = document.createElement("div");
  el.className = cls;
  el.innerHTML = html;
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
  return el;
}
const tools = {};
// An attachment's chip: its kind's icon, its name, its lines; the path on hover.
const ICONS = {
  file: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M4 1h5l4 4v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1Zm5 1.5V5h2.5L9 2.5Z"/></svg>',
  selection: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M2 3h12v1.5H2V3Zm0 4h8v1.5H2V7Zm0 4h10v1.5H2V11Z"/></svg>',
  problems: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M8 1.5 15 14H1L8 1.5Zm-.75 4.5v4h1.5V6h-1.5Zm0 5v1.5h1.5V11h-1.5Z"/></svg>',
};
function chip(c, title) {
  const b = document.createElement("span");
  b.className = "chip " + (c.kind || "file");
  b.setAttribute("role", "button"); b.tabIndex = 0;
  b.title = title || c.rel;
  b.innerHTML = (ICONS[c.kind] || ICONS.file) + '<span class="name">' + esc(c.name) + "</span>" + (c.lines ? '<span class="lines">' + esc(c.lines) + "</span>" : "");
  b.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); b.click(); } });
  return b;
}
window.addEventListener("message", (e) => handle(e.data));
// A message's actions: edit / retry / branch (each a new session, the old kept).
const ICON_EDIT = '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M11.1 1.9a1.5 1.5 0 0 1 2.1 0l.9.9a1.5 1.5 0 0 1 0 2.1L6 13H3v-3l8.1-8.1ZM4.5 10.6V11.5h.9l6.2-6.2-.9-.9-6.2 6.2Z"/></svg>';
const ICON_RETRY = '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M8 2.5a5.5 5.5 0 1 0 5.4 6.5h-1.5A4 4 0 1 1 8 4c1.1 0 2.1.45 2.83 1.17L9 7h5V2l-1.6 1.6A5.48 5.48 0 0 0 8 2.5Z"/></svg>';
const ICON_BRANCH = '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M5 2.5a1.5 1.5 0 0 0-.75 2.8v5.4a1.5 1.5 0 1 0 1.5 0V9.2c.3.2.7.3 1.25.3h2a2.5 2.5 0 0 0 2.4-1.8 1.5 1.5 0 1 0-1.55-.2A1 1 0 0 1 9 8H7a1.25 1.25 0 0 1-1.25-1.25V5.3A1.5 1.5 0 0 0 5 2.5Z"/></svg>';
function actions(el, vi, kinds) {
  el.querySelector(":scope > .msg-acts")?.remove();
  if (typeof vi !== "number") return;
  const row = document.createElement("div"); row.className = "msg-acts";
  for (const [mode, icon, label] of kinds) {
    const b = document.createElement("button"); b.type = "button"; b.className = "ghost icon"; b.innerHTML = icon;
    b.title = label; b.setAttribute("aria-label", label);
    b.onclick = () => vscode.postMessage({ type: "branch", vi, text: mode });
    row.appendChild(b);
  }
  el.appendChild(row);
}
function handle(m) {
  switch (m.type) {
    case "restore": {
      // A session again: each item as it was shown.
      log.innerHTML = "";
      current = null;
      const bar = $("branchbar");
      bar.hidden = !m.parent;
      bar.innerHTML = "";
      if (m.parent) {
        const a = document.createElement("a"); a.innerHTML = ICON_BRANCH + " " + esc(T["chat.session.branchOf"].replace("{0}", m.parent.title || "…"));
        a.onclick = () => vscode.postMessage({ type: "parent" });
        bar.appendChild(a);
      }
      if (!m.items.length) { log.innerHTML = '<p class="empty">' + esc(T["chat.empty"]) + "</p>"; break; }
      let n = 0;
      for (const it of m.items) {
        if (it.kind === "user") handle({ type: "user", text: it.text, chips: it.chips, vi: it.vi });
        else if (it.kind === "assistant") { handle({ type: "render", html: it.html, codes: it.codes }); handle({ type: "assistantEnd", vi: it.vi }); }
        else if (it.kind === "tool") {
          const id = "r" + n++;
          handle({ type: "toolStart", id, name: it.name, args: it.args, path: it.path });
          handle({ type: "toolEnd", id, result: it.result, html: it.html, summary: it.summary });
        } else if (it.kind === "summary") {
          const d = add("summary-note", "<details><summary>" + esc(T["chat.session.summarized"].replace("{0}", it.count)) + "</summary><div>" + esc(it.text).replace(/\\n/g, "<br>") + "</div></details>");
          d.setAttribute("role", "note");
        } else if (it.kind === "error") handle({ type: "error", text: it.text });
      }
      log.scrollTop = log.scrollHeight;
      break;
    }
    case "usage": {
      const u = $("usage");
      const pct = Math.min(100, Math.round((m.used / Math.max(1, m.total)) * 100));
      u.hidden = m.used < 200;
      u.textContent = pct + "%";
      u.className = "ghost" + (pct >= 80 ? " full" : pct >= 55 ? " half" : "");
      u.title = T["chat.session.usage"].replace("{0}", m.used.toLocaleString()).replace("{1}", m.total.toLocaleString()) + "\\n" + T["chat.session.compact"];
      break;
    }
    case "setInput": input.value = m.text; input.focus(); input.setSelectionRange(m.text.length, m.text.length); break;
    case "clear": log.innerHTML = '<p class="empty">' + esc(T["chat.empty"]) + "</p>"; current = null; break;
    case "user": {
      const el = add("msg user", esc(m.text));
      if (m.chips && m.chips.length) {
        const row = document.createElement("div"); row.className = "sent-chips";
        for (const c of m.chips) {
          const lines = !c.line ? "" : c.to && c.to !== c.line ? c.line + "–" + c.to : String(c.line);
          const b = chip({ kind: c.kind, name: c.name, rel: c.rel, lines }, c.rel + (lines ? ":" + lines : ""));
          b.onclick = () => vscode.postMessage({ type: "openUri", path: c.uri, line: c.line });
          row.appendChild(b);
        }
        el.appendChild(row);
      }
      actions(el, m.vi, [["edit", ICON_EDIT, T["chat.session.edit"]]]);
      break;
    }
    case "assistantStart": thinkingEl?.remove(); thinkingEl = null; current = add("msg assistant", ""); break;
    case "render": {
      if (!current) current = add("msg assistant", "");
      // Rendered and escaped by the extension (markdown.ts).
      const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      current._codes = m.codes; current.innerHTML = m.html;
      if (stick) log.scrollTop = log.scrollHeight;
      break;
    }
    case "assistantEnd": {
      // Its file links: checked, and those to files not there made plain.
      if (current) {
        actions(current, m.vi, [["retry", ICON_RETRY, T["chat.session.retry"]], ["branch", ICON_BRANCH, T["chat.session.branch"]]]);
        const id = "m" + Math.random().toString(36).slice(2);
        current.dataset.links = id;
        const paths = [...current.querySelectorAll("a.file")].map((a) => a.dataset.path).filter(Boolean);
        if (paths.length) vscode.postMessage({ type: "checkLinks", id, paths });
      }
      current = null;
      break;
    }
    case "links": {
      const msg = log.querySelector('[data-links="' + m.id + '"]');
      if (!msg) break;
      for (const a of msg.querySelectorAll("a.file")) {
        const to = m.found[a.dataset.path];
        if (to === undefined) continue;
        if (to === null) { a.replaceWith(...a.childNodes); continue; }
        a.dataset.path = to; a.title = to + (a.dataset.line ? ":" + a.dataset.line : "");
      }
      break;
    }
    case "thinking": if (!thinkingEl) thinkingEl = add("thinking", esc(T["chat.thinking"])); break;
    case "toolStart": {
      thinkingEl?.remove(); thinkingEl = null;
      const file = m.path ? '<a class="file" data-path="' + esc(m.path) + '" title="' + esc(m.path) + '"><code>' + esc(m.path) + "</code></a>" : "";
      tools[m.id] = add("tool", '<span class="name">' + esc(m.name) + "</span> " + file + '<span class="args">' + esc(m.args) + '</span><div class="state">' + esc(T["chat.tool.running"]) + "</div>");
      break;
    }
    case "approve": {
      const t = tools[m.id]; if (!t) break;
      t.classList.add("asking");
      const box = document.createElement("div"); box.className = "ask";
      box.innerHTML = "<span>" + esc(m.title) + (m.detail ? " — " + esc(m.detail) : "") + "</span>";
      const yes = document.createElement("button"); yes.className = "small"; yes.textContent = T["chat.allow"];
      const no = document.createElement("button"); no.className = "secondary"; no.textContent = T["chat.deny"];
      const answer = (ok) => { vscode.postMessage({ type: "approve", id: m.id, ok }); box.innerHTML = "<span>" + esc(ok ? T["chat.allowed"] : T["chat.denied"]) + "</span>"; t.classList.remove("asking"); };
      yes.onclick = () => answer(true); no.onclick = () => answer(false);
      box.append(yes, no); t.appendChild(box); yes.focus(); log.scrollTop = log.scrollHeight; break;
    }
    case "toolEnd": { const t = tools[m.id]; if (!t) break; t.querySelector(".state").innerHTML = "<details><summary>" + esc(m.summary || T["chat.tool.done"]) + "</summary><pre>" + (m.html ?? esc(m.result)) + "</pre></details>"; break; }
    case "progress": {
      thinkingEl?.remove(); thinkingEl = null;
      let p = log.querySelector(".progress");
      if (!p) p = add("progress", "");
      else log.appendChild(p);
      const bar = typeof m.percent === "number" ? '<div class="track"><div class="bar" style="width:' + Math.max(2, Math.min(100, m.percent)).toFixed(0) + '%"></div></div>' : "";
      p.setAttribute("role", "status");
      p.innerHTML = '<div><span class="spin" aria-hidden="true"></span>' + esc(m.text) + "</div>" + (m.sub ? '<div class="sub">' + esc(m.sub) + "</div>" : "") + bar;
      log.scrollTop = log.scrollHeight; break;
    }
    case "progressEnd": log.querySelector(".progress")?.remove(); break;
    case "error": thinkingEl?.remove(); thinkingEl = null; log.querySelector(".progress")?.remove(); add("error", esc(m.text)); break;
    case "busy": send.disabled = m.busy; stop.hidden = !m.busy; if (!m.busy) { thinkingEl?.remove(); thinkingEl = null; } break;
    case "context": {
      // The editor's file or selection (toggled), what was added (× each),
      // and "+ Add context".
      const box = $("ctx");
      box.hidden = false;
      box.innerHTML = "";
      if (m.current) {
        const c = chip(m.current, m.on ? T["chat.ctx.remove"] : T["chat.ctx.add"]);
        c.classList.add("current");
        if (!m.on) c.classList.add("off");
        c.setAttribute("aria-pressed", String(m.on));
        c.onclick = () => vscode.postMessage({ type: "attach", ok: !m.on });
        box.appendChild(c);
      }
      for (const p of m.pinned) {
        const c = chip(p, p.rel + (p.lines ? ":" + p.lines : ""));
        const x = document.createElement("span"); x.className = "x"; x.textContent = "×"; x.title = T["chat.ctx.unpin"];
        x.setAttribute("role", "button"); x.setAttribute("aria-label", T["chat.ctx.unpin"] + " " + p.name);
        x.onclick = (e) => { e.stopPropagation(); vscode.postMessage({ type: "unpin", id: p.id }); };
        c.onclick = () => vscode.postMessage({ type: "openUri", path: p.uri, line: p.lines ? Number(String(p.lines).split("–")[0]) : undefined });
        c.appendChild(x);
        box.appendChild(c);
      }
      const add = document.createElement("button");
      add.type = "button"; add.className = "add"; add.textContent = "+ " + T["chat.ctx.addContext"];
      add.onclick = () => vscode.postMessage({ type: "addContext" });
      box.appendChild(add);
      break;
    }
    case "focusInput": input.focus(); break;
    case "changes": {
      // The edits waiting in the editor: each file, then all at once.
      const box = $("changes");
      box.hidden = !m.files.length;
      box.innerHTML = "";
      if (!m.files.length) break;
      const head = document.createElement("div"); head.className = "chg-head";
      const n = m.files.reduce((a, f) => a + f.changes, 0);
      head.innerHTML = '<span class="chg-title">' + esc(T["chat.edits.bar"].replace("{0}", String(n)).replace("{1}", String(m.files.length))) + "</span>";
      const btn = (label, type, path, cls) => { const b = document.createElement("button"); b.type = "button"; b.className = cls || "secondary"; b.textContent = label; b.onclick = () => vscode.postMessage({ type, path }); return b; };
      head.append(btn(T["chat.edits.keepAll"], "keepAll", undefined, "small"), btn(T["chat.edits.undoAll"], "undoAll"));
      box.appendChild(head);
      for (const f of m.files) {
        const row = document.createElement("div"); row.className = "chg-file";
        const name = document.createElement("a"); name.className = "file"; name.textContent = f.rel; name.title = f.rel;
        name.onclick = () => vscode.postMessage({ type: "openFile", path: f.uri });
        const stat = document.createElement("span"); stat.className = "chg-stat";
        stat.innerHTML = '<span class="add">+' + f.added + '</span> <span class="del">−' + f.removed + "</span>";
        row.append(name, stat, btn(T["chat.edits.diff"], "diffFile", f.uri), btn("✓", "keepFile", f.uri), btn("↶", "undoFile", f.uri));
        row.lastChild.title = T["chat.edits.undo"]; row.lastChild.previousSibling.title = T["chat.edits.keep"];
        box.appendChild(row);
      }
      break;
    }
    case "status": {
      const s = $("status");
      s.textContent = m.text;
      s.className = m.ready ? "ready" : "";
      // Running on this computer: a lock, and what that means on hover.
      const lock = $("lock");
      lock.hidden = !m.ready;
      lock.title = m.ready ? T["chat.status.localTip"] : "";
      s.title = m.ready ? m.text + "\\n" + T["chat.status.localTip"] : m.text;
      lock.setAttribute("aria-label", T["chat.status.localTip"]);
      $("start").hidden = !m.canStart;
      break;
    }
  }
}
$("composer").addEventListener("submit", (e) => { e.preventDefault(); const text = input.value.trim(); if (!text || send.disabled) return; vscode.postMessage({ type: "send", text }); input.value = ""; });
input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("composer").requestSubmit(); } });
stop.onclick = () => vscode.postMessage({ type: "stop" });
log.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-act]");
  if (btn) {
    const msg = btn.closest(".msg");
    const code = msg?._codes?.[Number(btn.dataset.k)];
    if (code === undefined) return;
    vscode.postMessage({ type: btn.dataset.act, text: code });
    if (btn.dataset.act === "copy") { const was = btn.textContent; btn.textContent = T["chat.code.copied"]; setTimeout(() => { btn.textContent = was; }, 1200); }
    return;
  }
  const a = e.target.closest("a.file");
  if (a) vscode.postMessage({ type: "open", path: a.dataset.path, line: a.dataset.line ? Number(a.dataset.line) : undefined });
  const u = e.target.closest("a.url");
  if (u) vscode.postMessage({ type: "openUrl", path: u.dataset.href });
});
$("new").onclick = () => vscode.postMessage({ type: "new" });
$("history").onclick = () => vscode.postMessage({ type: "history" });
$("usage").onclick = () => vscode.postMessage({ type: "compact" });
$("start").onclick = () => vscode.postMessage({ type: "startModel" });
vscode.postMessage({ type: "ready" });
`;
