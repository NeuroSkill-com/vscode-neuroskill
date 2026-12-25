import * as vscode from "vscode";
import { tr } from "../l10n";

/** Longest selection sent along with a question, in characters. */
const MAX_SELECTION = 8000;

/** What the chat knows of the editor: a short label and the text sent to the model. */
export interface EditorSnapshot {
  label: string;
  prompt: string;
  /** For its chip: the file, and the lines selected (none: the whole file). */
  uri: string;
  rel: string;
  from?: number;
  to?: number;
  /** The selected text, if any (to pin it). */
  text?: string;
  lang: string;
}

/** Something attached to the next question (beside the editor's own). */
export interface Attachment {
  id: string;
  kind: "file" | "selection" | "problems";
  uri: string;
  rel: string;
  from?: number;
  to?: number;
  /** A pinned selection's text (files and problems are read when sent). */
  text?: string;
  lang?: string;
}

/** Longest a file is attached, and all of them together, in characters. */
const MAX_FILE = 12000;
const MAX_ALL = 30000;

/** An attachment as the model reads it: its text, marked where it is from. */
export async function attachmentPrompt(a: Attachment, budget: { left: number }): Promise<string> {
  if (budget.left <= 0) return "";
  let body: string;
  if (a.kind === "selection") {
    body = `${tr("chat.ctx.promptSelection", a.rel, a.lang ?? "", a.from ?? 1, a.to ?? 1)}\n\`\`\`${a.lang ?? ""}\n${a.text ?? ""}\n\`\`\``;
  } else if (a.kind === "problems") {
    const diags = vscode.languages.getDiagnostics(vscode.Uri.parse(a.uri));
    const lines = diags.map((d) => `- line ${d.range.start.line + 1}: ${d.message}`).join("\n");
    body = `${tr("chat.ctx.promptProblems", a.rel)}\n${lines || "-"}`;
  } else {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(a.uri));
    let text = doc.getText();
    if (text.length > MAX_FILE) text = `${text.slice(0, MAX_FILE)}\n${tr("chat.ctx.truncated")}`;
    body = `${tr("chat.ctx.promptAttached", a.rel, doc.languageId)}\n\`\`\`${doc.languageId}\n${text}\n\`\`\``;
  }
  const cut = body.slice(0, budget.left);
  budget.left -= cut.length;
  return cut;
}

/** A fresh budget for one question's attachments. */
export const attachmentBudget = () => ({ left: MAX_ALL });

/**
 * Follows the text editor the user works in, so the chat can attach it to a
 * question (like Copilot's implicit context) and put code back into it. The
 * last editor is kept while the chat has focus, when VS Code reports none.
 */
export class EditorContext implements vscode.Disposable {
  private _editor?: vscode.TextEditor = vscode.window.activeTextEditor;
  private readonly _subs: vscode.Disposable[] = [];
  private _timer?: NodeJS.Timeout;

  constructor(private readonly _onChange: () => void) {
    this._subs.push(
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (ed && isFileEditor(ed)) this._editor = ed;
        this._changed();
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (isFileEditor(e.textEditor)) this._editor = e.textEditor;
        this._changed();
      }),
    );
  }

  /** The editor to attach and insert into, if it is still open. */
  get editor(): vscode.TextEditor | undefined {
    const ed = this._editor;
    if (!ed || ed.document.isClosed) return undefined;
    return vscode.window.visibleTextEditors.find((v) => v.document === ed.document) ?? ed;
  }

  snapshot(): EditorSnapshot | undefined {
    const ed = this.editor;
    if (!ed) return undefined;
    const file = vscode.workspace.asRelativePath(ed.document.uri);
    const lang = ed.document.languageId;
    const sel = ed.selection;
    if (sel.isEmpty) {
      const line = sel.active.line + 1;
      return {
        label: tr("chat.ctx.file", file),
        prompt: tr("chat.ctx.promptFile", file, lang, line),
        uri: ed.document.uri.toString(),
        rel: file,
        lang,
      };
    }
    const from = sel.start.line + 1;
    const to = sel.end.line + 1;
    let code = ed.document.getText(sel);
    if (code.length > MAX_SELECTION) code = `${code.slice(0, MAX_SELECTION)}\n…`;
    return {
      label: tr("chat.ctx.selection", file, from, to),
      prompt: `${tr("chat.ctx.promptSelection", file, lang, from, to)}\n\`\`\`${lang}\n${code}\n\`\`\``,
      uri: ed.document.uri.toString(),
      rel: file,
      from,
      to,
      text: code,
      lang,
    };
  }

  /**
   * The code around the cursor or a short selection — the function (or
   * class) it is in, by the editor's outline, else the lines near it — so a
   * question about "this" has what it means: `undefined` when the
   * selection is long enough already.
   */
  async around(): Promise<string | undefined> {
    const ed = this.editor;
    if (!ed) return undefined;
    const doc = ed.document;
    const sel = ed.selection;
    if (sel.end.line - sel.start.line >= 4) return undefined;
    const line = sel.active.line;
    let from = Math.max(0, line - 15);
    let to = Math.min(doc.lineCount - 1, line + 25);
    let name = "";
    try {
      const syms = await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>(
        "vscode.executeDocumentSymbolProvider",
        doc.uri,
      );
      const inner = innermost(syms ?? [], line);
      if (inner) {
        from = inner.range.start.line;
        to = Math.min(inner.range.end.line, from + 150);
        name = inner.name;
      }
    } catch {
      // no outline for this language
    }
    if (!name) {
      // No outline: the top-level item around it, by its indentation.
      const block = enclosingBlock((i) => doc.lineAt(i).text, doc.lineCount, line);
      if (block) [from, to] = block;
    }
    const code = doc.getText(new vscode.Range(from, 0, to, doc.lineAt(to).text.length));
    const file = vscode.workspace.asRelativePath(doc.uri);
    return `${tr("chat.ctx.promptAround", file, name || "-", from + 1, to + 1)}\n\`\`\`${doc.languageId}\n${code.slice(0, MAX_SELECTION)}\n\`\`\``;
  }

  /** Put `code` in the editor: over the selection if there is one, else at the cursor. */
  async insert(code: string): Promise<boolean> {
    const ed = this.editor;
    if (!ed) {
      void vscode.window.showInformationMessage(tr("chat.ctx.noEditor"));
      return false;
    }
    const shown = await vscode.window.showTextDocument(ed.document, { viewColumn: ed.viewColumn, preserveFocus: false });
    return shown.edit((b) => {
      for (const s of shown.selections) b.replace(s, code);
    });
  }

  dispose(): void {
    if (this._timer) clearTimeout(this._timer);
    for (const s of this._subs) s.dispose();
  }

  private _changed(): void {
    // Selections change on every keystroke; tell the chat a moment later.
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(this._onChange, 150);
  }
}

/**
 * The top-level item (a function, a type…) around line `at`, by
 * indentation: up to the unindented line it starts at (with the comments
 * and attributes above it), down to its unindented closing line — or
 * `undefined` if the file is not laid out so (then the lines near it).
 */
export function enclosingBlock(line: (i: number) => string, count: number, at: number): [number, number] | undefined {
  const top = (t: string) => /^\S/.test(t) && !/^[}\])]/.test(t) && !/^(\/\/|#|\*|\/\*|--|@)/.test(t);
  let start = at;
  while (start > 0 && !top(line(start))) start--;
  if (!top(line(start))) return undefined;
  let end = start;
  for (let i = start + 1; i < count && i < start + 400; i++) {
    const t = line(i);
    if (/^[}\])]/.test(t)) {
      end = i;
      break;
    }
    if (top(t)) {
      // The next item: this one ended at its last line of code.
      end = i - 1;
      while (end > start && !line(end).trim()) end--;
      break;
    }
    end = i;
  }
  if (end < at) return undefined;
  // Its doc comments and attributes.
  while (start > 0 && /^(\/\/\/|\/\/!|#\[|@|\s*\*|\/\*\*)/.test(line(start - 1))) start--;
  return [start, end];
}

/** The deepest function, method or type around `line` in an outline. */
function innermost(syms: vscode.DocumentSymbol[], line: number): vscode.DocumentSymbol | undefined {
  const K = vscode.SymbolKind;
  const kinds = new Set([K.Function, K.Method, K.Constructor, K.Class, K.Struct, K.Interface, K.Enum, K.Module, K.Namespace, K.Object]);
  let best: vscode.DocumentSymbol | undefined;
  const walk = (list: vscode.DocumentSymbol[]) => {
    for (const s of list) {
      if (s.range.start.line <= line && line <= s.range.end.line) {
        if (kinds.has(s.kind)) best = s;
        walk(s.children ?? []);
      }
    }
  };
  walk(syms.filter((s): s is vscode.DocumentSymbol => "range" in s));
  return best;
}

const isFileEditor = (ed: vscode.TextEditor) => ed.document.uri.scheme === "file" || ed.document.uri.scheme === "untitled";

/** Open `rel` (relative to the workspace, or absolute) at `line`, 1-based. */
export async function openReference(rel: string, line?: number): Promise<void> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri;
  const uri = rel.startsWith("/") || !root ? vscode.Uri.file(rel) : vscode.Uri.joinPath(root, rel);
  try {
    await vscode.workspace.fs.stat(uri);
  } catch {
    // Not a path from the workspace root: look it up by name.
    const found = await vscode.workspace.findFiles(`**/${rel.replace(/^\.?\//, "")}`, "**/node_modules/**", 1);
    if (!found.length) {
      // (quietly: a name in an answer that is not a file here is no error)
      vscode.window.setStatusBarMessage(tr("chat.ctx.notFound", rel), 4000);
      return;
    }
    return openAt(found[0], line);
  }
  return openAt(uri, line);
}

async function openAt(uri: vscode.Uri, line?: number): Promise<void> {
  const pos = new vscode.Position(Math.max(0, (line ?? 1) - 1), 0);
  await vscode.window.showTextDocument(uri, { selection: new vscode.Range(pos, pos), preview: true, viewColumn: vscode.ViewColumn.One });
}

/** The editor actions on a selection, and what each asks. */
export const SELECTION_ACTIONS = {
  explain: "chat.act.explain",
  fix: "chat.act.fix",
  tests: "chat.act.tests",
  docs: "chat.act.docs",
} as const;
export type SelectionAction = keyof typeof SELECTION_ACTIONS;

/** "Fix with NeuroSkill" in the light bulb, for an error or a warning. */
export class FixWithChat implements vscode.CodeActionProvider {
  static readonly kinds = [vscode.CodeActionKind.QuickFix];

  provideCodeActions(doc: vscode.TextDocument, _range: vscode.Range, ctx: vscode.CodeActionContext): vscode.CodeAction[] {
    return ctx.diagnostics
      .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
      .slice(0, 3)
      .map((d) => {
        const action = new vscode.CodeAction(tr("chat.act.fixDiagnostic"), vscode.CodeActionKind.QuickFix);
        action.diagnostics = [d];
        action.command = {
          command: "neuroskill.chat.fixDiagnostic",
          title: action.title,
          arguments: [doc.uri, d.range, d.message],
        };
        return action;
      });
  }
}

/** The question for a diagnostic: the message, where, and the lines around it. */
export function diagnosticPrompt(doc: vscode.TextDocument, range: vscode.Range, message: string): string {
  const file = vscode.workspace.asRelativePath(doc.uri);
  const first = Math.max(0, range.start.line - 5);
  const last = Math.min(doc.lineCount - 1, range.end.line + 5);
  const code = doc.getText(new vscode.Range(first, 0, last, doc.lineAt(last).text.length));
  return `${tr("chat.act.fixPrompt", file, range.start.line + 1, message)}\n\n\`\`\`${doc.languageId}\n${code}\n\`\`\``;
}
