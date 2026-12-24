import * as path from "path";
import * as vscode from "vscode";
import type { DaemonClient } from "../daemon-client";
import type { ServerPrep } from "./model";
import type { ChangeTracker } from "./edits";
import { needsApproval, runTool, toolDefs, type ToolContext } from "./tools";

/** A message as the OpenAI chat API has it. */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** What the chat view is told as a turn goes. */
export interface AgentEvents {
  /** Visible text of the reply being written. */
  delta(text: string): void;
  /** The model is thinking (its reasoning, not shown as the answer). */
  thinking(text: string): void;
  toolStart(id: string, name: string, args: string, asks: boolean): void;
  toolEnd(id: string, result: string): void;
  /** Ask to go ahead with a tool that changes something. */
  approve(id: string, title: string, detail: string): Promise<boolean>;
  /** One assistant message is complete (another may follow after tools). */
  messageEnd(): void;
  /** The app is getting its model ready first: downloading or loading it. */
  prep?(p: ServerPrep): void;
  /** What the model is doing before its first words (`prefill`, …). */
  phase?(name: string): void;
  /**
   * Older messages `[from, to)` (indices in `messages`) became one summary
   * to fit the context; `count` questions were in them.
   */
  compressed?(info: { from: number; to: number; summary: string; count: number }): void;
}

export interface AgentOptions {
  /** A model of the app's catalog to chat with (empty: its code model). */
  model?: string;
  maxRounds: number;
  maxTokens: number;
  temperature: number;
  instructions: string;
  /** The model's context, in tokens (the app says; a guess until it does). */
  contextTokens?: number;
}

/** A rough token count: ~3.5 characters a token for code and English. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 3.5);

/** The marker a summary of earlier messages starts with. */
export const SUMMARY_PREFIX = "(Summary of our earlier conversation, kept short to fit the context:)";

/** A tool result older than the current question, beyond this, is shortened first. */
const OLD_RESULT_CHARS = 600;

/** The instructions in front of every conversation. */
export function systemPrompt(root: vscode.Uri | undefined, extra: string): string {
  const ed = vscode.window.activeTextEditor;
  const open = ed && root ? path.relative(root.fsPath, ed.document.uri.fsPath) : undefined;
  return [
    "You are NeuroSkill's coding assistant inside VS Code. You help the developer read, understand and change the code in their workspace.",
    root ? `Workspace folder: ${root.fsPath}. Paths you pass to tools are relative to it.` : "No folder is open; you cannot use file tools.",
    open ? `The developer has ${open} (${ed!.document.languageId}) open in the editor.` : "",
    "Rules:",
    "- After the question there may be the editor's context: the selected code, and the function around it. When the question is about code (\"this\", \"the code\", explain, fix, test…) it means that code: answer from it directly — do not search for it. If the question is not about it, do not review or describe it.",
    "- Act, don't narrate: to use a tool, call it. Never write out steps you would take, never ask the developer to run a tool, never write placeholder paths like <path_to_file>.",
    "- Look before you change: read a file (read_file, search_text, list_files) before editing it. Never invent file contents.",
    "- Make small, exact edits with edit_file; use write_file only for new files or full rewrites.",
    "- Your edits go into the editor for the developer to keep or undo; commands need their approval. If they decline, ask what they want instead.",
    "- Keep answers short. Put code in fenced blocks with the language.",
    "- Greetings, thanks and small talk: just reply, in a sentence. No tools.",
    "- Use only paths that exist: find them with list_files or search_text first.",
    "- Never call the same tool with the same arguments twice; the result is already above.",
    "- brain_state and file_focus tell you how the developer is doing (focus, fatigue). Use them only when asked about that.",
    extra.trim() ? `Developer's instructions:\n${extra.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The context assumed until the app says the model's. */
const DEFAULT_CONTEXT = 4096;

/** One conversation with the NeuroSkill LLM and the workspace tools. */
export class ChatAgent {
  readonly messages: ChatMessage[] = [];
  private _abort?: AbortController;

  constructor(
    private readonly _client: DaemonClient,
    private readonly _root: vscode.Uri | undefined,
    /** Edits go in the editor for review (Copilot's way); else approved first. */
    private readonly _changes?: ChangeTracker,
  ) {}

  get busy(): boolean {
    return this._abort !== undefined;
  }

  /** Continue a saved conversation (its messages, without the system prompt). */
  load(messages: ChatMessage[]): void {
    this.messages.length = 0;
    this.messages.push(...messages.map((m) => ({ ...m })));
  }

  /** How much of the model's context the conversation fills, in tokens. */
  usage(opts: Pick<AgentOptions, "contextTokens" | "instructions" | "maxTokens">): { used: number; total: number } {
    const sys = this.messages[0]?.role === "system" ? [] : [systemPrompt(this._root, opts.instructions)];
    return { used: this._tokens(sys), total: opts.contextTokens ?? DEFAULT_CONTEXT };
  }

  private _tokens(extra: string[] = []): number {
    const tools = this._root ? estimateTokens(JSON.stringify(toolDefs())) : 0;
    const msgs = this.messages.reduce(
      (n, m) => n + 4 + estimateTokens(m.content) + (m.tool_calls ? estimateTokens(JSON.stringify(m.tool_calls)) : 0),
      0,
    );
    return tools + msgs + extra.reduce((n, t) => n + estimateTokens(t), 0);
  }

  /**
   * Fits the conversation in the model's context, leaving room for the
   * reply: old tool results shortened first, then the oldest questions and
   * answers summarized by the model (the last `keep` questions kept whole).
   */
  private async _fit(events: AgentEvents, opts: AgentOptions): Promise<void> {
    const total = opts.contextTokens ?? DEFAULT_CONTEXT;
    const budget = Math.max(1024, total - opts.maxTokens - 256);
    if (this._tokens() <= budget) return;
    const lastUser = this.messages.map((m) => m.role).lastIndexOf("user");
    for (let i = 1; i < lastUser; i++) {
      const m = this.messages[i];
      if (m.role === "tool" && m.content.length > OLD_RESULT_CHARS) {
        const left = m.content.length - 500;
        m.content = `${m.content.slice(0, 500)}\n… (${left} more characters left out to save context; call the tool again if you need them)`;
      }
    }
    if (this._tokens() <= budget) return;
    // The last two questions kept whole if that fits; else only the last.
    if (!(await this.compact(events, opts, 2)) || this._tokens() > budget) await this.compact(events, opts, 1);
    // Still too long (one huge question): the oldest go, unsummarized —
    // never the question being answered, nor the summary.
    const first = () => (this.messages[1]?.content.startsWith(SUMMARY_PREFIX) ? 3 : 1);
    while (this._tokens() > budget && first() < this.messages.map((m) => m.role).lastIndexOf("user")) {
      this.messages.splice(first(), 1);
    }
  }

  /**
   * Summarizes all but the last `keep` questions (and their answers) into
   * one message, by the model; whether anything was summarized.
   */
  async compact(events: AgentEvents, opts: AgentOptions, keep = 1): Promise<boolean> {
    const from = this.messages[0]?.role === "system" ? 1 : 0;
    const users = this.messages.map((m, i) => (m.role === "user" && !m.content.startsWith(SUMMARY_PREFIX) ? i : -1)).filter((i) => i >= from);
    if (users.length <= keep) return false;
    const to = users[users.length - keep];
    const older = this.messages.slice(from, to);
    if (older.length < 2) return false;
    // What the developer said, kept in their words (a small model's summary
    // can drop a name): earlier summaries' list carried on, then each question.
    const said: string[] = [];
    for (const m of older) {
      if (m.content.startsWith(SUMMARY_PREFIX)) {
        const body = m.content.slice(SUMMARY_PREFIX.length);
        const list = /What the developer said:\n([\s\S]*?)(?:\n\n|$)/.exec(body)?.[1];
        // (its list; or, written otherwise, its bullets)
        const lines = (list ?? body.split(/\nNotes:\n/)[0]).split("\n").filter((l) => l.startsWith("- "));
        said.push(...lines);
      } else if (m.role === "user") {
        said.push(`- ${m.content.split(/\n\n\(/)[0].replace(/\s+/g, " ").trim().slice(0, 200)}`);
      }
    }
    const earlier = older.find((m) => m.content.startsWith(SUMMARY_PREFIX));
    const earlierNotes = earlier ? /Notes:\n([\s\S]*)$/.exec(earlier.content)?.[1]?.trim() : undefined;
    const transcript = older
      .filter((m) => !m.content.startsWith(SUMMARY_PREFIX))
      .map((m) => {
        if (m.role === "user") return `Developer: ${m.content.slice(0, 1200)}`;
        if (m.role === "tool") return `Tool result: ${m.content.slice(0, 300)}`;
        const calls = (m.tool_calls ?? []).map((c) => `(called ${c.function.name} ${c.function.arguments.slice(0, 160)})`).join(" ");
        return `Assistant: ${m.content.slice(0, 800)} ${calls}`.trim();
      })
      .join("\n\n")
      .slice(-16000);
    // (not `post`: its few seconds are too short for the model to write it)
    type Reply = { choices?: { message?: { content?: string } }[] };
    const got: Reply | null = await this._client
      .stream(
        "/chat/completions",
        {
          messages: [
            { role: "system", content: "You write short notes about a conversation, for an assistant to continue it later." },
            {
              role: "user",
              content:
                (earlierNotes ? `<earlier-notes>\n${earlierNotes}\n</earlier-notes>\n\n` : "") +
                `<conversation>\n${transcript}\n</conversation>\n\n` +
                "Write notes on the conversation above: facts about the developer's project, the files, functions and types involved, " +
                "what was found or changed, decisions, and what is still open. 3 to 8 short bullets, at most 150 words. " +
                "Do not repeat the conversation; do not answer it.",
            },
          ],
          tool_choice: "none",
          reasoning_effort: "none",
          role: "code",
          ...(opts.model ? { model: opts.model } : {}),
          stream: false,
          max_tokens: 300,
          temperature: 0.2,
        },
        AbortSignal.timeout(120_000),
      )
      .then((r) => (r.ok ? (r.json() as Promise<Reply>) : null))
      .catch(() => null);
    let notes = got?.choices?.[0]?.message?.content?.trim() ?? "";
    // An echo of the transcript is no summary.
    if (/^(Developer|Assistant):/m.test(notes) || notes.length > 1500) notes = "";
    notes ||= earlierNotes ?? "";
    const summary = [`What the developer said:\n${said.slice(-12).join("\n")}`, notes ? `Notes:\n${notes}` : ""]
      .filter(Boolean)
      .join("\n\n");
    this.messages.splice(
      from,
      to - from,
      { role: "user", content: `${SUMMARY_PREFIX}\n${summary}` },
      { role: "assistant", content: "Understood — continuing from there." },
    );
    events.compressed?.({ from, to, summary, count: users.length - keep });
    return true;
  }

  stop(): void {
    this._abort?.abort();
  }

  /** The user said `text`: answer, using tools as needed, until done. */
  async send(text: string, events: AgentEvents, opts: AgentOptions): Promise<void> {
    if (this.busy) throw new Error("A reply is still being written.");
    const sys = systemPrompt(this._root, opts.instructions);
    if (this.messages[0]?.role === "system") this.messages[0].content = sys;
    else this.messages.unshift({ role: "system", content: sys });
    this.messages.push({ role: "user", content: text });

    this._abort = new AbortController();
    const ctx: ToolContext | undefined = this._root
      ? { root: this._root, client: this._client, approve: async () => true, changes: this._changes }
      : undefined;
    // A small model can call the same tool over and over: a repeat is not
    // run again, and after two the model is made to answer.
    const seen = new Set<string>();
    let repeats = 0;
    try {
      for (let round = 0; round < opts.maxRounds; round++) {
        await this._fit(events, opts);
        const reply = await this._complete(events, opts);
        events.messageEnd();
        this.messages.push({ role: "assistant", content: reply.content, ...(reply.toolCalls.length ? { tool_calls: reply.toolCalls } : {}) });
        if (!reply.toolCalls.length) return;
        for (const call of reply.toolCalls) {
          if (this._abort.signal.aborted) return;
          const key = `${call.function.name}:${call.function.arguments}`;
          if (seen.has(key)) {
            repeats++;
            this.messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: `You already called ${call.function.name} with these arguments; its result is above. Do not call it again — answer the user now.`,
            });
            continue;
          }
          seen.add(key);
          const asks = needsApproval(call.function.name, Boolean(this._changes));
          events.toolStart(call.id, call.function.name, call.function.arguments, asks);
          const result = ctx
            ? await runTool(call.function.name, call.function.arguments, {
                ...ctx,
                approve: (title, detail) => events.approve(call.id, title, detail),
              })
            : "No folder is open in VS Code, so there is no workspace to use tools on.";
          events.toolEnd(call.id, result);
          this.messages.push({ role: "tool", tool_call_id: call.id, content: result });
        }
        if (repeats >= 2) {
          await this._finalAnswer(events, opts);
          return;
        }
      }
      await this._finalAnswer(events, opts);
    } finally {
      this._abort = undefined;
    }
  }

  /**
   * Out of rounds, or stuck repeating: one more reply with no tools, so the
   * user always gets an answer from what was found.
   */
  private async _finalAnswer(events: AgentEvents, opts: AgentOptions): Promise<void> {
    if (this._abort?.signal.aborted) return;
    await this._fit(events, opts);
    this.messages.push({ role: "user", content: "Answer my question now, from what you have found. Do not call any tools." });
    const reply = await this._complete(events, opts, true);
    events.messageEnd();
    // The nudge was ours, not the user's: it leaves the history.
    this.messages.pop();
    this.messages.push({ role: "assistant", content: reply.content });
  }

  /** One streamed completion: its text and the tool calls it asked for. */
  private async _complete(events: AgentEvents, opts: AgentOptions, noTools = false): Promise<{ content: string; toolCalls: ToolCall[] }> {
    // The app does whatever the model needs first (download, load) and
    // says so in the stream; the client only asks.
    let resp: Response;
    try {
      resp = await this._client.stream(
        "/chat/completions",
        {
          messages: this.messages,
          // Without tools: `tool_choice: "none"`, else the app would use its own
          // (bash and the rest) without asking in VS Code.
          ...(this._root && !noTools ? { tools: toolDefs() } : { tool_choice: "none" }),
          // The app's model for code (beside Ask's, or the same), or the one
          // named in `neuroskill.chat.model`.
          role: "code",
          ...(opts.model ? { model: opts.model } : {}),
          stream: true,
          max_tokens: opts.maxTokens,
          temperature: opts.temperature,
        },
        this._abort?.signal,
      );
    } catch (err) {
      if (this._abort?.signal.aborted) return { content: "", toolCalls: [] };
      throw new Error("The NeuroSkill app is not reachable. Start it, then send again.");
    }
    if (resp.status === 401) throw new Error("The NeuroSkill app refused the token.");
    if (!resp.ok || !resp.body) throw new Error(`The NeuroSkill app answered HTTP ${resp.status}.`);
    // Not a stream: the app said why (no model loaded, for one).
    if (!(resp.headers.get("content-type") ?? "").includes("event-stream")) {
      const body = (await resp.json().catch(() => ({}))) as { error?: unknown };
      throw new Error(typeof body.error === "string" ? body.error : "The NeuroSkill app did not stream a reply.");
    }

    let content = "";
    let toolCalls: ToolCall[] = [];
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          let msg: any;
          try {
            msg = JSON.parse(data);
          } catch {
            continue;
          }
          if (msg.error) throw new Error(msg.error.message ?? String(msg.error));
          if (!msg.choices && typeof msg.error === "string") throw new Error(msg.error);
          const delta = msg.choices?.[0]?.delta ?? {};
          if (delta.phase === "download" || delta.phase === "loading") events.prep?.(delta as ServerPrep);
          else if (typeof delta.phase === "string") events.phase?.(delta.phase);
          if (typeof delta.content === "string" && delta.content) {
            content += delta.content;
            events.delta(delta.content);
          }
          if (typeof delta.reasoning_content === "string" && delta.reasoning_content) events.thinking(delta.reasoning_content);
          if (Array.isArray(delta.tool_calls)) toolCalls = delta.tool_calls as ToolCall[];
        }
      }
    } catch (err) {
      if (this._abort?.signal.aborted) return { content, toolCalls: [] };
      throw err;
    }
    return { content, toolCalls };
  }
}
