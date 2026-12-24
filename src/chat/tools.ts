import { exec } from "child_process";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { DaemonClient } from "../daemon-client";
import type { ChangeTracker } from "./edits";

/** An OpenAI-style tool definition, as sent to the model. */
export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** What a tool needs from the chat around it. */
export interface ToolContext {
  root: vscode.Uri;
  client?: DaemonClient;
  /** Ask the user; true to go ahead. `detail` is shown with the question. */
  approve(title: string, detail: string): Promise<boolean>;
  /**
   * Edits go in the editor at once, kept or undone there (as Copilot's);
   * without it, they are approved first and written.
   */
  changes?: ChangeTracker;
}

interface Tool {
  def: ToolDef;
  /** Changes the workspace or runs something: asks first. */
  needsApproval: boolean;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/** Read limits, so one call cannot fill the model's context. */
const MAX_LINES = 400;
const MAX_CHARS = 24_000;
const EXCLUDE = "**/{node_modules,.git,target,dist,out,build,.venv,__pycache__}/**";

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v) throw new Error(`missing "${name}"`);
  return v;
};
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** A workspace-relative path as a URI; refuses anything outside the workspace. */
export function inWorkspace(root: vscode.Uri, rel: string): vscode.Uri {
  // A model's stand-in (`<path_to_file>`, `path/to/x`), not a path.
  if (/[<>{}]|\bpath[_/ ]to\b|\byour[_-]/i.test(rel)) {
    throw new Error(`"${rel}" is a placeholder, not a path. Find the real one with search_text or list_files, or use the file in the editor context.`);
  }
  const abs = path.resolve(root.fsPath, rel);
  const back = path.relative(root.fsPath, abs);
  if (back.startsWith("..") || path.isAbsolute(back)) throw new Error(`${rel} is outside the workspace`);
  return vscode.Uri.file(abs);
}

const relative = (root: vscode.Uri, uri: vscode.Uri) => path.relative(root.fsPath, uri.fsPath) || ".";

/** An error as the model (and the developer) should read it: once, short, paths relative. */
export function readableError(err: unknown, root: vscode.Uri | undefined): string {
  let msg = (err instanceof Error ? err.message : String(err)).replace(/^(Error:\s*)+/i, "");
  const missing = /ENOENT[^']*'([^']+)'/.exec(msg) ?? /EntryNotFound[^(]*\(([^)]+)\)/.exec(msg);
  if (missing) {
    const p = missing[1].replace(/^file:\/\//, "");
    const rel = root ? path.relative(root.fsPath, p) : p;
    msg = `no file ${rel || p} — find real paths with search_text or list_files`;
  }
  return root ? msg.split(`${root.fsPath}/`).join("") : msg;
}

async function readText(uri: vscode.Uri): Promise<string> {
  // An open document's unsaved text is what the user sees.
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
  if (open) return open.getText();
  return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
}

const clip = (s: string) => (s.length > MAX_CHARS ? `${s.slice(0, MAX_CHARS)}\n… (cut at ${MAX_CHARS} characters)` : s);

/** Show the change in a diff editor before asking about it. */
async function showDiff(uri: vscode.Uri, before: string, after: string, title: string): Promise<void> {
  const dir = path.join(os.tmpdir(), "neuroskill-chat");
  await vscode.workspace.fs.createDirectory(vscode.Uri.file(dir));
  const stamp = Date.now();
  const left = vscode.Uri.file(path.join(dir, `${stamp}-before-${path.basename(uri.fsPath)}`));
  const right = vscode.Uri.file(path.join(dir, `${stamp}-after-${path.basename(uri.fsPath)}`));
  await vscode.workspace.fs.writeFile(left, Buffer.from(before, "utf8"));
  await vscode.workspace.fs.writeFile(right, Buffer.from(after, "utf8"));
  await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: true });
}

async function writeAndOpen(uri: vscode.Uri, text: string): Promise<void> {
  await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
  if (open) {
    // Through the editor, so it can be undone there.
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(0, 0, open.lineCount, 0), text);
    await vscode.workspace.applyEdit(edit);
    await open.save();
  } else {
    await vscode.workspace.fs.writeFile(uri, Buffer.from(text, "utf8"));
  }
  await vscode.window.showTextDocument(uri, { preview: false, preserveFocus: true });
}

const TOOLS: Tool[] = [
  {
    def: {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file in the workspace, with line numbers. Optionally a line range.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path relative to the workspace" },
            start_line: { type: "integer", description: "First line (1-based)" },
            end_line: { type: "integer", description: "Last line" },
          },
          required: ["path"],
        },
      },
    },
    needsApproval: false,
    async run(args, ctx) {
      const uri = inWorkspace(ctx.root, str(args.path, "path"));
      const lines = (await readText(uri)).split("\n");
      const start = Math.max(1, num(args.start_line) ?? 1);
      const end = Math.min(lines.length, num(args.end_line) ?? start + MAX_LINES - 1, start + MAX_LINES - 1);
      const body = lines.slice(start - 1, end).map((l, i) => `${start + i}\t${l}`).join("\n");
      const more = end < lines.length ? `\n… ${lines.length - end} more lines (read with start_line=${end + 1})` : "";
      return clip(`${relative(ctx.root, uri)} (lines ${start}-${end} of ${lines.length})\n${body}${more}`);
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "list_files",
        description: "List files in the workspace matching a glob (default: all).",
        parameters: {
          type: "object",
          properties: {
            glob: { type: "string", description: "Glob relative to the workspace, e.g. src/**/*.ts" },
          },
        },
      },
    },
    needsApproval: false,
    async run(args, ctx) {
      const glob = typeof args.glob === "string" && args.glob ? args.glob : "**/*";
      const files = await vscode.workspace.findFiles(new vscode.RelativePattern(ctx.root, glob), EXCLUDE, 300);
      const list = files.map((f) => relative(ctx.root, f)).sort();
      return list.length ? clip(list.join("\n")) : `No files match ${glob}`;
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "search_text",
        description: "Find lines containing some text (any case) in the workspace's files.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Text to look for" },
            glob: { type: "string", description: "Only files matching this glob" },
          },
          required: ["query"],
        },
      },
    },
    needsApproval: false,
    async run(args, ctx) {
      const query = str(args.query, "query").toLowerCase();
      const glob = typeof args.glob === "string" && args.glob ? args.glob : "**/*";
      const files = await vscode.workspace.findFiles(new vscode.RelativePattern(ctx.root, glob), EXCLUDE, 2000);
      const hits: string[] = [];
      for (const f of files) {
        if (hits.length >= 60) break;
        let text: string;
        try {
          const stat = await vscode.workspace.fs.stat(f);
          if (stat.size > 1_000_000) continue;
          text = await readText(f);
        } catch {
          continue;
        }
        if (text.includes("\u0000")) continue; // binary
        text.split("\n").forEach((line, i) => {
          if (hits.length < 60 && line.toLowerCase().includes(query)) {
            hits.push(`${relative(ctx.root, f)}:${i + 1}: ${line.trim().slice(0, 200)}`);
          }
        });
      }
      return hits.length ? clip(hits.join("\n")) : `No matches for "${args.query}"`;
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "get_editor",
        description: "The file open in the editor: its path, language, cursor line, selected text and errors.",
        parameters: { type: "object", properties: {} },
      },
    },
    needsApproval: false,
    async run(_args, ctx) {
      const ed = vscode.window.activeTextEditor;
      if (!ed) return "No file is open in the editor.";
      const doc = ed.document;
      const selected = doc.getText(ed.selection).slice(0, 4000);
      const problems = vscode.languages
        .getDiagnostics(doc.uri)
        .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
        .slice(0, 20)
        .map((d) => `line ${d.range.start.line + 1}: ${d.message}`);
      return [
        `path: ${relative(ctx.root, doc.uri)}`,
        `language: ${doc.languageId}`,
        `cursor line: ${ed.selection.active.line + 1} of ${doc.lineCount}`,
        selected ? `selected text:\n${selected}` : "no selection",
        problems.length ? `problems:\n${problems.join("\n")}` : "no problems",
      ].join("\n");
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "edit_file",
        description: "Replace one exact piece of text in a file with new text. old_text must appear exactly once; read the file first.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path relative to the workspace" },
            old_text: { type: "string", description: "The exact text to replace" },
            new_text: { type: "string", description: "What replaces it" },
          },
          required: ["path", "old_text", "new_text"],
        },
      },
    },
    needsApproval: true,
    async run(args, ctx) {
      const rel = str(args.path, "path");
      const uri = inWorkspace(ctx.root, rel);
      const before = await readText(uri);
      const oldText = str(args.old_text, "old_text");
      const newText = typeof args.new_text === "string" ? args.new_text : "";
      const count = before.split(oldText).length - 1;
      if (count === 0) return `old_text was not found in ${rel}; read the file and copy the text exactly.`;
      if (count > 1) return `old_text appears ${count} times in ${rel}; include more surrounding lines so it is unique.`;
      const after = before.replace(oldText, () => newText);
      if (ctx.changes) return ctx.changes.apply(uri, rel, after, false);
      await showDiff(uri, before, after, `NeuroSkill: edit ${rel}`);
      if (!(await ctx.approve(`Edit ${rel}`, `Replace ${oldText.split("\n").length} line(s)`))) return "The user declined this edit.";
      await writeAndOpen(uri, after);
      return `Edited ${rel}.`;
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "write_file",
        description: "Create a file, or replace a whole file, with the given content.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path relative to the workspace" },
            content: { type: "string", description: "The file's full new content" },
          },
          required: ["path", "content"],
        },
      },
    },
    needsApproval: true,
    async run(args, ctx) {
      const rel = str(args.path, "path");
      const uri = inWorkspace(ctx.root, rel);
      const content = typeof args.content === "string" ? args.content : "";
      let before = "";
      let exists = true;
      try {
        before = await readText(uri);
      } catch {
        exists = false;
      }
      if (ctx.changes) return ctx.changes.apply(uri, rel, content, !exists);
      await showDiff(uri, before, content, `NeuroSkill: ${exists ? "rewrite" : "create"} ${rel}`);
      const title = exists ? `Rewrite ${rel}` : `Create ${rel}`;
      if (!(await ctx.approve(title, `${content.split("\n").length} line(s)`))) return "The user declined writing this file.";
      await writeAndOpen(uri, content);
      return `${exists ? "Rewrote" : "Created"} ${rel}.`;
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "run_command",
        description: "Run a shell command in the workspace folder (tests, builds, git status…) and return its output.",
        parameters: {
          type: "object",
          properties: { command: { type: "string", description: "The command line" } },
          required: ["command"],
        },
      },
    },
    needsApproval: true,
    async run(args, ctx) {
      const command = str(args.command, "command");
      if (!(await ctx.approve("Run a command", command))) return "The user declined running this command.";
      return new Promise((resolve) => {
        exec(command, { cwd: ctx.root.fsPath, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
          resolve(clip(`exit code ${code}\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`));
        });
      });
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "brain_state",
        description: "The developer's current focus, flow and fatigue from NeuroSkill (EEG and editor activity).",
        parameters: { type: "object", properties: {} },
      },
    },
    needsApproval: false,
    async run(_args, ctx) {
      if (!ctx.client) return "NeuroSkill is not connected.";
      const [flow, fatigue] = await Promise.all([
        ctx.client.post<unknown>("/brain/flow-state", { windowSecs: 300 }),
        ctx.client.get<unknown>("/brain/fatigue"),
      ]);
      return JSON.stringify({ flow, fatigue });
    },
  },
  {
    def: {
      type: "function",
      function: {
        name: "file_focus",
        description: "How the developer has worked on a file this week: time, edits, undos and EEG focus there vs. their average.",
        parameters: {
          type: "object",
          properties: { path: { type: "string", description: "Path relative to the workspace" } },
          required: ["path"],
        },
      },
    },
    needsApproval: false,
    async run(args, ctx) {
      if (!ctx.client) return "NeuroSkill is not connected.";
      const uri = inWorkspace(ctx.root, str(args.path, "path"));
      // A made-up path gets all-zero stats, which a small model then retries.
      try {
        await vscode.workspace.fs.stat(uri);
      } catch {
        return `There is no file ${relative(ctx.root, uri)} in the workspace. Find real paths with list_files or search_text.`;
      }
      const since = Math.floor(Date.now() / 1000) - 7 * 86_400;
      return JSON.stringify(await ctx.client.post<unknown>("/brain/file-stats", { path: uri.fsPath, since }));
    },
  },
];

export const toolDefs = (): ToolDef[] => TOOLS.map((t) => t.def);

/** Whether a tool asks first. With edits reviewed in the editor, the edit tools do not. */
export const needsApproval = (name: string, reviewEdits = false): boolean =>
  reviewEdits && (name === "edit_file" || name === "write_file")
    ? false
    : (TOOLS.find((t) => t.def.function.name === name)?.needsApproval ?? true);

/** Run one call; a failure becomes the result the model sees. */
export async function runTool(name: string, rawArgs: string, ctx: ToolContext): Promise<string> {
  const tool = TOOLS.find((t) => t.def.function.name === name);
  if (!tool) return `There is no tool named ${name}. The tools are: ${TOOLS.map((t) => t.def.function.name).join(", ")}.`;
  let args: Record<string, unknown>;
  try {
    args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return `The arguments were not valid JSON: ${rawArgs.slice(0, 200)}`;
  }
  try {
    return await tool.run(args, ctx);
  } catch (err) {
    return `Error: ${readableError(err, ctx.root)}`;
  }
}
