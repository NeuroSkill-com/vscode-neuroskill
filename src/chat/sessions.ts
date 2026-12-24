import type * as vscode from "vscode";
import type { ChatMessage } from "./agent";

/** A file or selection that went with a question, as its chip shows it. */
export interface SentChip {
  kind: string;
  uri: string;
  rel: string;
  name: string;
  line?: number;
  to?: number;
}

/**
 * What the chat showed, item by item, to show it again (a session opened,
 * the window reloaded). `at` / `upTo` tie an item to the model's messages:
 * where its question starts, where its answer ends — for editing, retrying
 * and branching from it; gone once those messages are summarized.
 */
export type ViewItem =
  | { kind: "user"; text: string; chips: SentChip[]; at?: number }
  | { kind: "assistant"; text: string; upTo?: number }
  | { kind: "tool"; name: string; args: string; path?: string; result: string; html?: string; summary: string }
  | { kind: "summary"; text: string; count: number }
  | { kind: "error"; text: string };

export interface Session {
  id: string;
  title: string;
  created: number;
  updated: number;
  /** The model's history, without the system prompt (made fresh each turn). */
  messages: ChatMessage[];
  view: ViewItem[];
  /** The session (and its title) this one branched from. */
  parent?: { id: string; title: string };
}

export interface SessionMeta {
  id: string;
  title: string;
  updated: number;
  /** Questions asked. */
  turns: number;
  parent?: { id: string; title: string };
}

const INDEX = "neuroskill.chat.sessions";
const CURRENT = "neuroskill.chat.current";
const KEY = (id: string) => `neuroskill.chat.session.${id}`;
/** Sessions kept per workspace (the oldest go first). */
const MAX_SESSIONS = 60;
/** A tool's result kept for showing again (the model's copy is kept whole). */
const MAX_SHOWN_RESULT = 4000;

export const newSessionId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/** A session's title: its first question, on one line. */
export function titleOf(question: string): string {
  const line = question.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line || "…";
}

export function emptySession(): Session {
  const now = Date.now();
  return { id: newSessionId(), title: "", created: now, updated: now, messages: [], view: [] };
}

/** A branch of `s`: its first `messages` and `view` items, as a session of its own. */
export function branchOf(s: Session, messages: number, view: number, title?: string): Session {
  const now = Date.now();
  return {
    id: newSessionId(),
    title: title ?? s.title,
    created: now,
    updated: now,
    messages: s.messages.slice(0, messages).map((m) => ({ ...m })),
    view: s.view.slice(0, view).map((v) => ({ ...v })),
    parent: { id: s.id, title: s.title },
  };
}

/** The chat's sessions, kept in the workspace's state (each under its own key). */
export class SessionStore {
  constructor(private readonly _state: vscode.Memento) {}

  list(): SessionMeta[] {
    return [...(this._state.get<SessionMeta[]>(INDEX) ?? [])].sort((a, b) => b.updated - a.updated);
  }

  get(id: string): Session | undefined {
    return this._state.get<Session>(KEY(id));
  }

  get currentId(): string | undefined {
    return this._state.get<string>(CURRENT);
  }

  async setCurrent(id: string | undefined): Promise<void> {
    await this._state.update(CURRENT, id);
  }

  /** Saves `s` (an empty one is not kept). */
  async save(s: Session): Promise<void> {
    if (!s.view.length) return;
    s.updated = Date.now();
    const view = s.view.map((v) =>
      v.kind === "tool" && v.result.length > MAX_SHOWN_RESULT
        ? { ...v, result: `${v.result.slice(0, MAX_SHOWN_RESULT)}\n…`, html: undefined }
        : v,
    );
    await this._state.update(KEY(s.id), { ...s, view });
    const meta: SessionMeta = {
      id: s.id,
      title: s.title,
      updated: s.updated,
      turns: s.view.filter((v) => v.kind === "user").length,
      parent: s.parent,
    };
    const all = this.list().filter((m) => m.id !== s.id);
    all.unshift(meta);
    for (const old of all.splice(MAX_SESSIONS)) await this._state.update(KEY(old.id), undefined);
    await this._state.update(INDEX, all);
  }

  async rename(id: string, title: string): Promise<void> {
    const s = this.get(id);
    if (!s) return;
    s.title = title;
    await this.save(s);
  }

  async delete(id: string): Promise<void> {
    await this._state.update(KEY(id), undefined);
    await this._state.update(
      INDEX,
      this.list().filter((m) => m.id !== id),
    );
    if (this.currentId === id) await this.setCurrent(undefined);
  }
}
