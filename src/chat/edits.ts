import * as vscode from "vscode";
import { tr } from "../l10n";

/**
 * The chat's edits as Copilot makes them: applied in the editor at once
 * (unsaved, undoable), shown there — added lines tinted, removed ones noted —
 * and kept or undone a change at a time (CodeLens on each), a file at a time,
 * or all together (the chat's bar).
 *
 * Per file, what it was before the first pending edit is kept (`base`); the
 * changes are a line diff of that against the file now, so several edits to
 * one file are separate changes, and the user's own typing in between stays.
 */

/** A run of changed lines: `base[baseStart, baseEnd)` became `now[nowStart, nowEnd)`. */
export interface Hunk {
  baseStart: number;
  baseEnd: number;
  nowStart: number;
  nowEnd: number;
}

interface PendingFile {
  uri: vscode.Uri;
  rel: string;
  base: string;
  /** It did not exist before the chat wrote it. */
  created: boolean;
  hunks: Hunk[];
}

/** What the chat shows of the pending changes. */
export interface PendingSummary {
  rel: string;
  uri: string;
  changes: number;
  added: number;
  removed: number;
}

const splitLines = (s: string) => s.split("\n");

/**
 * The changed runs between two texts' lines: common start and end trimmed,
 * the middle by longest common subsequence (one run if too big for that).
 */
export function diffLines(a: string[], b: string[]): Hunk[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0 || n * m > 4_000_000) return [{ baseStart: start, baseEnd: endA, nowStart: start, nowEnd: endB }];
  // LCS lengths from the end.
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = a[start + i] === b[start + j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: Hunk | undefined;
  const close = () => {
    if (open) hunks.push(open);
    open = undefined;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      close();
      i++;
      j++;
    } else if (j < m && (i === n || lcs[i * w + j + 1] >= lcs[(i + 1) * w + j])) {
      open ??= { baseStart: start + i, baseEnd: start + i, nowStart: start + j, nowEnd: start + j };
      j++;
      open.nowEnd = start + j;
    } else {
      open ??= { baseStart: start + i, baseEnd: start + i, nowStart: start + j, nowEnd: start + j };
      i++;
      open.baseEnd = start + i;
    }
  }
  close();
  return hunks;
}

export class ChangeTracker implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly _files = new Map<string, PendingFile>();
  private readonly _changed = new vscode.EventEmitter<void>();
  /** The pending changes changed (the chat's bar and the CodeLens follow). */
  readonly onDidChange = this._changed.event;
  readonly onDidChangeCodeLenses = this._changed.event;
  private readonly _subs: vscode.Disposable[] = [];
  private readonly _added = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private readonly _removed = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor("editorError.foreground"), margin: "0 0 0 1em", fontStyle: "italic" },
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.deletedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });

  constructor() {
    this._subs.push(
      this._changed,
      this._added,
      this._removed,
      vscode.languages.registerCodeLensProvider({ scheme: "file" }, this),
      // The user typing: the changes follow the text.
      vscode.workspace.onDidChangeTextDocument((e) => {
        const f = this._files.get(e.document.uri.toString());
        if (f) this._refresh(f, e.document);
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => this._decorateAll()),
    );
  }

  /** The commands its CodeLens and the chat's buttons run (once, by the extension). */
  registerCommands(): vscode.Disposable {
    return vscode.Disposable.from(
      vscode.commands.registerCommand("neuroskill.chat.keepChange", (uri: string, i: number) => this.keepHunk(uri, i)),
      vscode.commands.registerCommand("neuroskill.chat.undoChange", (uri: string, i: number) => this.undoHunk(uri, i)),
      vscode.commands.registerCommand("neuroskill.chat.keepFile", (uri: string) => this.keepFile(uri)),
      vscode.commands.registerCommand("neuroskill.chat.undoFile", (uri: string) => this.undoFile(uri)),
      vscode.commands.registerCommand("neuroskill.chat.diffFile", (uri: string) => this.showDiff(uri)),
      vscode.commands.registerCommand("neuroskill.chat.keepAll", () => this.keepAll()),
      vscode.commands.registerCommand("neuroskill.chat.undoAll", () => this.undoAll()),
    );
  }

  dispose(): void {
    for (const s of this._subs) s.dispose();
  }

  /** The files with changes waiting, for the chat. */
  pending(): PendingSummary[] {
    return [...this._files.values()].map((f) => ({
      rel: f.rel,
      uri: f.uri.toString(),
      changes: f.hunks.length,
      added: f.hunks.reduce((n, h) => n + h.nowEnd - h.nowStart, 0),
      removed: f.hunks.reduce((n, h) => n + h.baseEnd - h.baseStart, 0),
    }));
  }

  /**
   * Put `after` in the editor for `uri` (created first if `created`),
   * unsaved, its changes shown for keeping or undoing. A short account.
   */
  async apply(uri: vscode.Uri, rel: string, after: string, created: boolean): Promise<string> {
    if (created) {
      const make = new vscode.WorkspaceEdit();
      make.createFile(uri, { ignoreIfExists: true });
      await vscode.workspace.applyEdit(make);
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const key = uri.toString();
    // The text before the first change waiting: what Undo returns to.
    if (!this._files.has(key)) {
      this._files.set(key, { uri, rel, base: created ? "" : doc.getText(), created, hunks: [] });
    }
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(0, 0, doc.lineCount, 0), after);
    if (!(await vscode.workspace.applyEdit(edit))) return `Could not edit ${rel}.`;
    const f = this._files.get(key)!;
    this._refresh(f, doc);
    const editor = await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: true });
    const first = f.hunks[0];
    if (first) {
      const at = new vscode.Position(Math.min(first.nowStart, doc.lineCount - 1), 0);
      editor.revealRange(new vscode.Range(at, at), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    const added = f.hunks.reduce((n, h) => n + h.nowEnd - h.nowStart, 0);
    const removed = f.hunks.reduce((n, h) => n + h.baseEnd - h.baseStart, 0);
    return `${created ? "Created" : "Edited"} ${rel} (+${added} −${removed}); the user reviews it in the editor (Keep / Undo).`;
  }

  async keepHunk(key: string, i: number): Promise<void> {
    const f = this._files.get(key);
    const h = f?.hunks[i];
    if (!f || !h) return;
    const doc = await vscode.workspace.openTextDocument(f.uri);
    // Kept: the base takes this change in.
    const base = splitLines(f.base);
    base.splice(h.baseStart, h.baseEnd - h.baseStart, ...splitLines(doc.getText()).slice(h.nowStart, h.nowEnd));
    f.base = base.join("\n");
    await this._settle(f, doc);
  }

  async undoHunk(key: string, i: number): Promise<void> {
    const f = this._files.get(key);
    const h = f?.hunks[i];
    if (!f || !h) return;
    const doc = await vscode.workspace.openTextDocument(f.uri);
    const old = splitLines(f.base).slice(h.baseStart, h.baseEnd);
    // The lines back as they were (the others left as they are now).
    const edit = new vscode.WorkspaceEdit();
    const end = h.nowEnd < doc.lineCount ? new vscode.Position(h.nowEnd, 0) : doc.lineAt(doc.lineCount - 1).range.end;
    const tail = h.nowEnd < doc.lineCount ? "\n" : "";
    const text = old.length ? old.join("\n") + tail : "";
    const start =
      h.nowEnd >= doc.lineCount && h.nowStart > 0 && !old.length
        ? doc.lineAt(h.nowStart - 1).range.end // the file's last lines: their newline goes too
        : new vscode.Position(h.nowStart, 0);
    edit.replace(f.uri, new vscode.Range(start, end), text);
    await vscode.workspace.applyEdit(edit);
    await this._settle(f, doc);
  }

  async keepFile(key: string): Promise<void> {
    const f = this._files.get(key);
    if (!f) return;
    const doc = await vscode.workspace.openTextDocument(f.uri);
    f.base = doc.getText();
    await this._settle(f, doc);
  }

  async undoFile(key: string): Promise<void> {
    const f = this._files.get(key);
    if (!f) return;
    const doc = await vscode.workspace.openTextDocument(f.uri);
    if (f.created) {
      // Made by the chat: gone again.
      this._files.delete(key);
      const del = new vscode.WorkspaceEdit();
      del.deleteFile(f.uri, { ignoreIfNotExists: true });
      await vscode.workspace.applyEdit(del);
      this._decorateAll();
      this._changed.fire();
      return;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.replace(f.uri, new vscode.Range(0, 0, doc.lineCount, 0), f.base);
    await vscode.workspace.applyEdit(edit);
    await this._settle(f, doc);
  }

  async keepAll(): Promise<void> {
    for (const key of [...this._files.keys()]) await this.keepFile(key);
  }

  async undoAll(): Promise<void> {
    for (const key of [...this._files.keys()]) await this.undoFile(key);
  }

  /** Before and after, side by side. */
  async showDiff(key: string): Promise<void> {
    const f = this._files.get(key);
    if (!f) return;
    const left = vscode.Uri.parse(`untitled:${f.rel}.before`);
    const doc = await vscode.workspace.openTextDocument(left);
    const fill = new vscode.WorkspaceEdit();
    fill.replace(left, new vscode.Range(0, 0, doc.lineCount, 0), f.base);
    await vscode.workspace.applyEdit(fill);
    await vscode.commands.executeCommand("vscode.diff", left, f.uri, tr("chat.edits.diffTitle", f.rel));
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const f = this._files.get(doc.uri.toString());
    if (!f || !f.hunks.length) return [];
    const key = f.uri.toString();
    const top = new vscode.Range(0, 0, 0, 0);
    const lenses = [
      new vscode.CodeLens(top, { title: tr("chat.edits.fileTitle", f.hunks.length), command: "neuroskill.chat.diffFile", arguments: [key] }),
      new vscode.CodeLens(top, { title: `✓ ${tr("chat.edits.keepAll")}`, command: "neuroskill.chat.keepFile", arguments: [key] }),
      new vscode.CodeLens(top, { title: `↶ ${tr("chat.edits.undoAll")}`, command: "neuroskill.chat.undoFile", arguments: [key] }),
    ];
    f.hunks.forEach((h, i) => {
      const line = Math.min(h.nowStart, doc.lineCount - 1);
      const at = new vscode.Range(line, 0, line, 0);
      lenses.push(
        new vscode.CodeLens(at, { title: `✓ ${tr("chat.edits.keep")}`, command: "neuroskill.chat.keepChange", arguments: [key, i] }),
        new vscode.CodeLens(at, { title: `↶ ${tr("chat.edits.undo")}`, command: "neuroskill.chat.undoChange", arguments: [key, i] }),
      );
    });
    return lenses;
  }

  /** The changes again from the text now; settled files leave the list (and are saved). */
  private async _settle(f: PendingFile, doc: vscode.TextDocument): Promise<void> {
    this._refresh(f, doc);
    if (!f.hunks.length) {
      this._files.delete(f.uri.toString());
      if (doc.isDirty) await doc.save();
      this._decorateAll();
      this._changed.fire();
    }
  }

  private _refresh(f: PendingFile, doc: vscode.TextDocument): void {
    f.hunks = diffLines(splitLines(f.base), splitLines(doc.getText()));
    this._decorateAll();
    this._changed.fire();
  }

  private _decorateAll(): void {
    for (const ed of vscode.window.visibleTextEditors) {
      const f = this._files.get(ed.document.uri.toString());
      const added: vscode.Range[] = [];
      const removed: vscode.DecorationOptions[] = [];
      if (f) {
        const base = splitLines(f.base);
        for (const h of f.hunks) {
          for (let l = h.nowStart; l < h.nowEnd && l < ed.document.lineCount; l++) added.push(new vscode.Range(l, 0, l, 0));
          const gone = h.baseEnd - h.baseStart;
          if (gone > 0) {
            const line = Math.max(0, Math.min(h.nowEnd > h.nowStart ? h.nowStart : h.nowStart - 1, ed.document.lineCount - 1));
            const old = base.slice(h.baseStart, h.baseEnd);
            const hover = new vscode.MarkdownString();
            hover.appendCodeblock(old.map((l) => `- ${l}`).join("\n"), "diff");
            removed.push({
              range: ed.document.lineAt(line).range,
              hoverMessage: hover,
              renderOptions: { after: { contentText: `− ${tr("chat.edits.removed", gone)}` } },
            });
          }
        }
      }
      ed.setDecorations(this._added, added);
      ed.setDecorations(this._removed, removed);
    }
  }
}
