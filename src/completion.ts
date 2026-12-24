import * as vscode from "vscode";
import type { DaemonClient } from "./daemon-client";

/** Code before the cursor sent along, in characters. */
const MAX_BEFORE = 4000;
/** Code after the cursor sent along. */
const MAX_AFTER = 1200;
/** The file around the cursor, for its own names (87% right on held-out code, a third more often). */
const FILE_BEFORE = 20000;
const FILE_AFTER = 8000;

/** What `POST /suggest/code` answers. */
interface CodeSuggestion {
  completion?: string | null;
  /** `index` (the workspace's n-grams), `gpt` (the tiny code model), `coder` (Qwen2.5-Coder), `loading`. */
  source?: string;
}

/**
 * Ghost text as you type, from the NeuroSkill app (`/suggest/code`): first
 * an index of this workspace's own code (instant, no model), then a tiny code
 * model, then — if turned on — a code model with fill-in-the-middle. A
 * request is cancelled as soon as you type on.
 */
export class NeuroSkillCompletions implements vscode.InlineCompletionItemProvider {
  constructor(private readonly _client: DaemonClient) {}

  async provideInlineCompletionItems(
    doc: vscode.TextDocument,
    pos: vscode.Position,
    ctx: vscode.InlineCompletionContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlineCompletionItem[] | undefined> {
    const cfg = vscode.workspace.getConfiguration("neuroskill.completions");
    if (!cfg.get<boolean>("enabled", true)) return undefined;
    if (ctx.selectedCompletionInfo) return undefined; // the suggest widget is open
    const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri;
    if (!root || root.scheme !== "file") return undefined;

    // Typing fast: wait for a pause (the index answers at once; this keeps
    // a model from being asked on every key).
    if (ctx.triggerKind === vscode.InlineCompletionTriggerKind.Automatic) {
      await new Promise((r) => setTimeout(r, cfg.get<number>("delayMs", 40)));
      if (token.isCancellationRequested) return undefined;
    }

    const text = doc.getText();
    const offset = doc.offsetAt(pos);
    const before = text.slice(Math.max(0, offset - MAX_BEFORE), offset);
    const after = text.slice(offset, offset + MAX_AFTER);
    // More of the file, for the app to learn its own names from first —
    // less the cursor's line, so it stays the same (and is learned once)
    // while that line is typed.
    const lineStart = doc.offsetAt(new vscode.Position(pos.line, 0));
    const lineEnd = doc.offsetAt(doc.lineAt(pos.line).range.end);
    const file = text.slice(Math.max(0, lineStart - FILE_BEFORE), lineStart) + text.slice(lineEnd, lineEnd + FILE_AFTER);
    if (!before.trim()) return undefined;

    const abort = new AbortController();
    const sub = token.onCancellationRequested(() => abort.abort());
    try {
      const resp = await this._client.stream(
        "/suggest/code",
        {
          root: root.fsPath,
          path: vscode.workspace.asRelativePath(doc.uri),
          language: doc.languageId,
          before,
          after,
          file,
          model: cfg.get<boolean>("model", false),
        },
        abort.signal,
      );
      if (!resp.ok || token.isCancellationRequested) return undefined;
      const got = (await resp.json()) as CodeSuggestion;
      const raw = got.completion ?? "";
      if (!raw) return undefined;
      // The index's text is exact; a model's is tidied first.
      const linePrefix = doc.lineAt(pos.line).text.slice(0, pos.character);
      const insert = got.source === "index" ? raw : cleanCompletion(raw, linePrefix, after);
      if (!insert.trim() || token.isCancellationRequested) return undefined;
      return [new vscode.InlineCompletionItem(insert, new vscode.Range(pos, pos))];
    } catch {
      return undefined; // cancelled, or the app went away
    } finally {
      sub.dispose();
    }
  }
}

/** Saved files go to the workspace's index at once (else it learns them at its next start). */
export function learnOnSave(client: DaemonClient): vscode.Disposable {
  return vscode.workspace.onDidSaveTextDocument((doc) => {
    const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri;
    if (!root || root.scheme !== "file" || doc.getText().length > 512 * 1024) return;
    if (!vscode.workspace.getConfiguration("neuroskill.completions").get<boolean>("enabled", true)) return;
    void client.post<unknown>("/suggest/learn", { root: root.fsPath, language: doc.languageId, text: doc.getText() });
  });
}

/**
 * A model's reply as text to insert at the cursor: without the markers and
 * fences it may add, without the code before the cursor it may repeat, and
 * cut where it runs into the code that already follows.
 */
export function cleanCompletion(raw: string, linePrefix: string, suffix: string): string {
  let s = raw
    .replace(/<\/?CURSOR>/g, "")
    .replace(/^\s*```[\w+-]*\n?/, "")
    .replace(/\n?```\s*$/, "");
  // On an indented blank line the model starts its own line and indentation.
  if (!linePrefix.trim()) s = s.replace(/^\s*\n/, "").replace(/^[ \t]+/, "");
  // It repeated the start of the current line.
  const typed = linePrefix.trimStart();
  if (typed && s.trimStart().startsWith(typed)) s = s.trimStart().slice(typed.length);

  // Cut at the first line that is the next line of code already there.
  const next = suffix.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
  if (next) {
    const lines = s.split("\n");
    const at = lines.findIndex((l, i) => i > 0 && l.trim() === next);
    if (at > 0) s = lines.slice(0, at).join("\n");
    // The same text as what follows the cursor on this line.
    const restOfLine = suffix.split("\n")[0];
    if (restOfLine.trim() && s.endsWith(restOfLine)) s = s.slice(0, -restOfLine.length);
  }
  return s.replace(/\s+$/, "");
}
