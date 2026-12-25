import * as assert from "assert";
import * as vscode from "vscode";
import { ChatAgent, SUMMARY_PREFIX, type AgentEvents, type ChatMessage } from "../../chat/agent";
import { SessionStore, branchOf, emptySession, titleOf, type Session } from "../../chat/sessions";
import type { DaemonClient } from "../../daemon-client";

class Mem implements vscode.Memento {
  m = new Map<string, unknown>();
  keys() {
    return [...this.m.keys()];
  }
  get<T>(k: string, d?: T) {
    return (this.m.has(k) ? this.m.get(k) : d) as T;
  }
  async update(k: string, v: unknown) {
    if (v === undefined) this.m.delete(k);
    else this.m.set(k, v);
  }
}

const events: AgentEvents = {
  delta: () => {},
  thinking: () => {},
  toolStart: () => {},
  toolEnd: () => {},
  approve: async () => true,
  messageEnd: () => {},
};
const opts = { maxRounds: 1, maxTokens: 256, temperature: 0, instructions: "" };

function chat(turns: number): Session {
  const s = emptySession();
  for (let i = 1; i <= turns; i++) {
    s.view.push({ kind: "user", text: `q${i}`, chips: [], at: s.messages.length });
    s.messages.push({ role: "user", content: `q${i}` }, { role: "assistant", content: `a${i}` });
    s.view.push({ kind: "assistant", text: `a${i}` });
  }
  s.title = titleOf("q1");
  return s;
}

suite("Chat sessions", () => {
  test("saved, listed newest first, renamed, deleted; empty ones not kept", async () => {
    const store = new SessionStore(new Mem());
    await store.save(emptySession());
    assert.strictEqual(store.list().length, 0);
    const a = chat(2);
    const b = chat(1);
    b.title = "second";
    await store.save(a);
    await new Promise((r) => setTimeout(r, 5));
    await store.save(b);
    assert.deepStrictEqual(store.list().map((m) => [m.title, m.turns]), [["second", 1], ["q1", 2]]);
    await store.rename(a.id, "renamed");
    assert.strictEqual(store.list()[0].title, "renamed");
    assert.strictEqual(store.get(a.id)?.messages.length, 4);
    await store.setCurrent(a.id);
    await store.delete(a.id);
    assert.strictEqual(store.get(a.id), undefined);
    assert.strictEqual(store.currentId, undefined);
    assert.deepStrictEqual(store.list().map((m) => m.title), ["second"]);
  });

  test("a branch copies the start and remembers where it came from", () => {
    const s = chat(3);
    // Edit the second question: everything before it.
    const b = branchOf(s, 2, 2);
    assert.deepStrictEqual(b.messages.map((m) => m.content), ["q1", "a1"]);
    assert.deepStrictEqual(b.view.map((v) => v.kind), ["user", "assistant"]);
    assert.deepStrictEqual(b.parent, { id: s.id, title: "q1" });
    assert.notStrictEqual(b.id, s.id);
    // The original is untouched.
    b.messages.push({ role: "user", content: "x" });
    assert.strictEqual(s.messages.length, 6);
  });

  test("titles are the first question, on one line, cut short", () => {
    assert.strictEqual(titleOf("  why\n does it   fail?  "), "why does it fail?");
    assert.ok(titleOf("x".repeat(100)).endsWith("…"));
    assert.ok(titleOf("x".repeat(100)).length <= 60);
  });
});

suite("Chat context compression", () => {
  const client = (summary: string | null) =>
    ({
      stream: async () =>
        summary === null
          ? { ok: false, json: async () => ({}) }
          : { ok: true, json: async () => ({ choices: [{ message: { content: summary } }] }) },
    }) as unknown as DaemonClient;

  test("compact: all but the last question become one summary", async () => {
    const agent = new ChatAgent(client("They asked about q1 and q2."), undefined);
    const msgs: ChatMessage[] = [{ role: "system", content: "sys" }];
    for (const i of [1, 2, 3]) msgs.push({ role: "user", content: `q${i}` }, { role: "assistant", content: `a${i}` });
    agent.load(msgs);
    let info: { from: number; to: number; count: number } | undefined;
    const done = await agent.compact({ ...events, compressed: (i) => (info = i) }, opts, 1);
    assert.ok(done);
    assert.deepStrictEqual(info && [info.from, info.to, info.count], [1, 5, 2]);
    assert.deepStrictEqual(
      agent.messages.map((m) => m.role),
      ["system", "user", "assistant", "user", "assistant"],
    );
    assert.ok(agent.messages[1].content.startsWith(SUMMARY_PREFIX));
    assert.ok(agent.messages[1].content.includes("q1 and q2"));
    assert.strictEqual(agent.messages[3].content, "q3");
    // A summary is not summarized again as a question of its own.
    assert.strictEqual(await agent.compact(events, opts, 1), false);
  });

  test("no answer from the app: the questions are kept as the summary", async () => {
    const agent = new ChatAgent(client(null), undefined);
    agent.load([
      { role: "user", content: "first question\nmore" },
      { role: "assistant", content: "a" },
      { role: "user", content: "second" },
    ]);
    assert.ok(await agent.compact(events, opts, 1));
    assert.ok(agent.messages[0].content.includes("- first question"));
  });

  test("a second compaction keeps the first summary whole", async () => {
    const agent = new ChatAgent(client(null), undefined);
    agent.load([
      { role: "user", content: `${SUMMARY_PREFIX}\n- My project is Zephyr-42\n- it is in Rust` },
      { role: "assistant", content: "ok" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "a2" },
      { role: "user", content: "q3" },
    ]);
    assert.ok(await agent.compact(events, opts, 1));
    assert.ok(agent.messages[0].content.includes("Zephyr-42") && agent.messages[0].content.includes("in Rust"), agent.messages[0].content);
  });

  test("fitting the context shortens old tool results before summarizing", async () => {
    const agent = new ChatAgent(client("S"), undefined);
    agent.load([
      { role: "system", content: "sys" },
      { role: "user", content: "q1" },
      { role: "assistant", content: "", tool_calls: [{ id: "t", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t", content: "x".repeat(9000) },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
    ]);
    const before = agent.usage({ ...opts, contextTokens: 2048 }).used;
    await (agent as unknown as { _fit: (e: AgentEvents, o: object) => Promise<void> })._fit(events, { ...opts, contextTokens: 2048 });
    const after = agent.usage({ ...opts, contextTokens: 2048 }).used;
    assert.ok(after < before / 3, `${before} -> ${after}`);
    // Shortened, not summarized: the question is still there.
    assert.strictEqual(agent.messages[1].content, "q1");
    assert.ok(agent.messages[3].content.includes("left out to save context"));
  });
});

suite("The code around the cursor, with no outline", () => {
  test("the top-level item it is in, with its doc comment", async () => {
    const { enclosingBlock } = await import("../../chat/editor");
    const src = [
      "use std::sync::Arc;", // 0
      "",
      "/// Extract.", // 2
      "fn a() {", // 3
      "    x();",
      "}", // 5
      "",
      "/// Generate.", // 7
      "#[inline]", // 8
      "fn b(s: &str) {", // 9
      "    let t = 1;", // 10
      "    t",
      "}", // 12
      "",
      "fn c() {}", // 14
    ];
    const at = (n: number) => enclosingBlock((i) => src[i], src.length, n);
    assert.deepStrictEqual(at(9), [7, 12]);
    assert.deepStrictEqual(at(10), [7, 12]);
    assert.deepStrictEqual(at(4), [2, 5]);
    assert.deepStrictEqual(at(14), [14, 14]);
  });

  test("python: an item ends where the next begins", async () => {
    const { enclosingBlock } = await import("../../chat/editor");
    const src = ["import os", "", "def f(x):", "    y = x", "    return y", "", "", "def g():", "    pass"];
    assert.deepStrictEqual(enclosingBlock((i) => src[i], src.length, 3), [2, 4]);
  });
});
