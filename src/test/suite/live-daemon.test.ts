import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { tokenPath } from "../../auth";
import { getConfig, type Config } from "../../config";
import { ChatAgent } from "../../chat/agent";
import { DaemonClient } from "../../daemon-client";
import { tr } from "../../l10n";
import { SidebarProvider } from "../../sidebar";

// End to end against a running NeuroSkill daemon. Opt-in: runTest.ts sets
// NEUROSKILL_E2E_PORT (and opens a workspace whose settings point the
// extension at that port) only when it is run with that variable.
const port = Number(process.env.NEUROSKILL_E2E_PORT ?? 0);
const base = `http://127.0.0.1:${port}/v1`;

function readToken(): string {
  return fs.readFileSync(tokenPath(), "utf-8").trim();
}

function configFor(p: number): Config {
  return { ...getConfig(), daemonHost: "127.0.0.1", daemonPort: p };
}

async function call(method: "GET" | "POST", route: string, body?: unknown): Promise<Response> {
  return fetch(`${base}${route}`, {
    method,
    headers: { Authorization: `Bearer ${readToken()}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(port ? suite : suite.skip)("Live daemon (NEUROSKILL_E2E_PORT)", function () {
  this.timeout(60_000);

  test("Daemon answers with the token the extension reads", async () => {
    const resp = await call("GET", "/activity/current-window");
    assert.strictEqual(resp.status, 200);
  });

  test("Extension is configured for the test daemon", () => {
    const cfg = vscode.workspace.getConfiguration("neuroskill");
    assert.strictEqual(cfg.get<number>("daemonPort"), port);
  });

  test("Opening and editing a file reaches the daemon", async () => {
    const ext = vscode.extensions.getExtension("neuroskill.neuroskill");
    assert.ok(ext);
    await ext.activate();

    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder, "the e2e workspace is open");
    const file = vscode.Uri.joinPath(folder.uri, "sample.ts");
    const since = Math.floor(Date.now() / 1000) - 5;

    const doc = await vscode.workspace.openTextDocument(file);
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((b) => b.insert(new vscode.Position(doc.lineCount, 0), "\nexport const added = 1;\nexport const more = 2;\n"));
    await doc.save();

    // The extension flushes every batchIntervalMs (500 in the e2e workspace).
    let row: { id: number; file_path: string; app_name: string; language: string } | undefined;
    for (let i = 0; i < 20 && !row; i++) {
      await sleep(500);
      const resp = await call("POST", "/activity/recent-files", { limit: 50, since });
      assert.strictEqual(resp.status, 200);
      const rows = (await resp.json()) as Array<{ id: number; file_path: string; app_name: string; language: string }>;
      row = rows.find((r) => r.file_path === file.fsPath);
    }
    assert.ok(row, `the daemon recorded ${file.fsPath}`);
    assert.strictEqual(row.app_name, "Visual Studio Code");

    let added = 0;
    for (let i = 0; i < 20 && added === 0; i++) {
      await sleep(500);
      const resp = await call("POST", "/activity/edit-chunks", { interaction_id: row.id });
      assert.strictEqual(resp.status, 200);
      const chunks = (await resp.json()) as Array<{ lines_added: number }>;
      added = chunks.reduce((n, c) => n + c.lines_added, 0);
    }
    assert.ok(added > 0, "the daemon recorded the edit's added lines");
  });

  test("Per-file stats count the edits made to a file", async () => {
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder);
    const file = vscode.Uri.joinPath(folder.uri, "sample.ts").fsPath;
    const since = Math.floor(Date.now() / 1000) - 86_400;
    const resp = await call("POST", "/brain/file-stats", { path: file, since });
    assert.strictEqual(resp.status, 200);
    const s = (await resp.json()) as { sessions: number; lines_added: number; file_path: string };
    assert.strictEqual(s.file_path, file);
    assert.ok(s.sessions >= 1, "a session");
    assert.ok(s.lines_added > 0, "the added lines");
  });

  test("Time on the file in front counts before switching away", async () => {
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder);
    const file = vscode.Uri.joinPath(folder.uri, "sample.ts").fsPath;
    // As the collector sends it every 30 s while the file stays in front.
    const sent = await call("POST", "/activity/vscode-events", [{ type: "file_dwell", path: file, dwell_secs: 95 }]);
    assert.ok(sent.ok);
    const since = Math.floor(Date.now() / 1000) - 86_400;
    const s = (await (await call("POST", "/brain/file-stats", { path: file, since })).json()) as { total_secs: number };
    assert.ok(s.total_secs >= 95, `time counted: ${s.total_secs}`);
  });

  // Every endpoint the extension's features call, with the method and body it sends.
  const now = Math.floor(Date.now() / 1000);
  const dayStart = now - (now % 86_400);
  const weekAgo = now - 7 * 86_400;
  const endpoints: Array<["GET" | "POST", string, unknown?]> = [
    ["POST", "/brain/flow-state", { windowSecs: 300 }],
    ["GET", "/brain/fatigue"],
    ["POST", "/brain/streak", { minDeepWorkMins: 60 }],
    ["POST", "/brain/task-type", { windowSecs: 300 }],
    ["POST", "/brain/struggle-predict", { windowSecs: 600 }],
    ["POST", "/brain/optimal-hours", { since: weekAgo, topN: 3 }],
    ["POST", "/brain/break-timing", { since: weekAgo }],
    ["POST", "/brain/eeg-range", { from: dayStart, to: now, maxPoints: 120 }],
    ["POST", "/brain/daily-report", { dayStart }],
    ["POST", "/brain/context-cost", { since: weekAgo }],
    ["POST", "/brain/cognitive-load", { groupBy: "file" }],
    ["POST", "/brain/code-eeg", { since: weekAgo }],
    ["POST", "/brain/file-stats", { path: "/nowhere.ts", since: weekAgo }],
    ["POST", "/brain/ai-deep-analytics", { since: weekAgo }],
    ["POST", "/activity/timeline", { since: dayStart, limit: 200 }],
    ["GET", "/validation/should-prompt"],
    ["GET", "/validation/config"],
  ];
  for (const [method, route, body] of endpoints) {
    test(`${method} ${route} answers`, async () => {
      const resp = await call(method, route, body);
      assert.ok(resp.status < 400, `${route}: HTTP ${resp.status} ${await resp.text()}`);
    });
  }

  test("A stale token is replaced by the app's current one", async () => {
    let refused = false;
    const client = new DaemonClient(configFor(port), "stale-token");
    client.onUnauthorized = () => { refused = true; };
    const flow = await client.post<unknown>("/brain/flow-state", { windowSecs: 300 });
    assert.ok(flow, "the request succeeds after re-reading the token file");
    assert.strictEqual(refused, false);
  });

  // The app accepts the token in its file, so it refuses one only when the
  // extension cannot read that file (none yet, another HOME or config root).
  // Point the lookup at an empty config root: the app's own file is untouched,
  // so this is safe against a real, running app.
  test("A token the app refuses is reported, not mistaken for connected", async () => {
    const saved = process.env.SKILL_DAEMON_CONFIG_ROOT;
    process.env.SKILL_DAEMON_CONFIG_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "neuroskill-no-token-"));
    try {
      let refused = false;
      const client = new DaemonClient(configFor(port), "stale-token");
      client.onUnauthorized = () => { refused = true; };
      const flow = await client.post<unknown>("/brain/flow-state", { windowSecs: 300 });
      assert.strictEqual(flow, null);
      assert.strictEqual(refused, true);
    } finally {
      fs.rmSync(process.env.SKILL_DAEMON_CONFIG_ROOT!, { recursive: true, force: true });
      if (saved === undefined) delete process.env.SKILL_DAEMON_CONFIG_ROOT;
      else process.env.SKILL_DAEMON_CONFIG_ROOT = saved;
    }
  });

  test("The sidebar shows the app's brain state", async () => {
    const ext = vscode.extensions.getExtension("neuroskill.neuroskill");
    assert.ok(ext);
    const sidebar = new SidebarProvider(ext.extensionUri);
    sidebar.setClient(new DaemonClient(configFor(port), readToken()));
    // A stand-in for the webview VS Code hands the provider: it keeps the page
    // and what is posted to it.
    const posted: Array<{ type: string; html?: string }> = [];
    const view = {
      webview: {
        html: "",
        options: {},
        cspSource: "vscode-resource:",
        asWebviewUri: (u: vscode.Uri) => u,
        postMessage: async (m: { type: string; html?: string }) => (posted.push(m), true),
        onDidReceiveMessage: () => ({ dispose() {} }),
      },
      onDidDispose: () => ({ dispose() {} }),
    };
    sidebar.resolveWebviewView(view as unknown as vscode.WebviewView, {} as vscode.WebviewViewResolveContext, {} as vscode.CancellationToken);
    const rendered = () => posted.filter((m) => m.type === "render").pop()?.html ?? "";
    for (let i = 0; i < 20 && (!rendered() || rendered().includes(tr("sidebar.connecting"))); i++) await sleep(500);

    // The page is built once, with a content security policy and a nonce'd script.
    assert.match(view.webview.html, /Content-Security-Policy/);
    assert.match(view.webview.html, /<script nonce="/);
    const html = rendered();
    assert.ok(!html.includes(tr("sidebar.disconnected")), "not the disconnected page");
    assert.ok(html.includes('data-command="neuroskill.togglePause"'), "has its actions");
    assert.ok(html.includes('class="source'), "says where the score comes from");
    assert.ok(html.includes('role="img"'), "the focus ring is labelled");
    // The file in the editor (the edit test left sample.ts open) is analysed.
    assert.ok(html.includes('data-id="thisFile"'), "a This file section");
    assert.ok(html.includes("sample.ts"), "for the file in front");
    assert.ok(html.includes('data-command="neuroskill.analyzeFile"'), "with Analyze");

    // A command's answer goes on top, and stays until closed.
    await sidebar.showResult(tr("status.title"), ["line one", "<b>two</b>"]);
    await sleep(300);
    for (let i = 0; i < 20 && !rendered().includes("line one"); i++) await sleep(500);
    assert.ok(rendered().includes("line one"));
    assert.ok(rendered().includes("&lt;b&gt;two&lt;/b&gt;"), "escaped");
    sidebar.dispose();

    const shots = process.env.NEUROSKILL_E2E_SHOTS;
    if (shots) {
      // The preview stylesheet stands in for VS Code's theme variables.
      const css = vscode.Uri.joinPath(ext.extensionUri, "media", "preview", "_styles.css").toString();
      const page = sidebar.snapshotHtml().replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "");
      fs.writeFileSync(path.join(shots, "sidebar.html"), page.replace("<head>", `<head><link rel="stylesheet" href="${css}">`));
    }
  });

  // Needs a model loaded in the app (NEUROSKILL_E2E_LLM=1): the whole loop,
  // the model asking for workspace tools and answering from their results.
  (process.env.NEUROSKILL_E2E_LLM ? test : test.skip)("Chat: the model reads a file through a tool and answers", async function () {
    this.timeout(240_000);
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder);
    const agent = new ChatAgent(new DaemonClient(configFor(port), readToken()), folder.uri);
    const tools: string[] = [];
    let text = "";
    await agent.send("Read the file sample.ts with the read_file tool and tell me which names it exports.", {
      delta: (t) => { text += t; },
      thinking: () => {},
      toolStart: (_id, name) => tools.push(name),
      toolEnd: () => {},
      approve: async () => false,
      messageEnd: () => {},
    }, { maxRounds: 4, maxTokens: 768, temperature: 0.1, instructions: "" });
    assert.ok(tools.includes("read_file"), `tools used: ${tools.join(", ") || "none"}`);
    const toolMsg = agent.messages.find((m) => m.role === "tool");
    assert.ok(toolMsg?.content.includes("sample.ts"), "the tool result went back to the model");
    assert.ok(text.trim().length > 0, "an answer");
  });

  // "hey" once looped on file_focus for 8 rounds with no answer: a repeat
  // is not rerun, and the turn always ends in words.
  (process.env.NEUROSKILL_E2E_LLM ? test : test.skip)("Chat: small talk always gets an answer", async function () {
    this.timeout(240_000);
    const folder = vscode.workspace.workspaceFolders?.[0];
    const agent = new ChatAgent(new DaemonClient(configFor(port), readToken()), folder?.uri);
    let text = "";
    const tools: string[] = [];
    await agent.send("hey", {
      delta: (t) => { text += t; },
      thinking: () => {},
      toolStart: (_id, name) => tools.push(name),
      toolEnd: () => {},
      approve: async () => false,
      messageEnd: () => {},
    }, { maxRounds: 8, maxTokens: 512, temperature: 0.2, instructions: "" });
    assert.ok(text.trim().length > 0, `no answer; tools: ${tools.join(", ")}`);
    const runs = agent.messages.filter((m) => m.role === "tool" && !m.content.startsWith("You already called")).length;
    assert.ok(runs <= 8, `tools actually run: ${runs}`);
  });

  // A long conversation in a small context: older turns are summarized by
  // the real model, and it still answers from what the summary kept.
  (process.env.NEUROSKILL_E2E_LLM ? test : test.skip)("Chat: a full context is summarized and the chat goes on", async function () {
    this.timeout(600_000);
    const agent = new ChatAgent(new DaemonClient(configFor(port), readToken()), undefined);
    const summaries: string[] = [];
    let text = "";
    const ev = {
      delta: (t: string) => { text += t; },
      thinking: () => {},
      toolStart: () => {},
      toolEnd: () => {},
      approve: async () => false,
      messageEnd: () => {},
      compressed: (i: { summary: string }) => summaries.push(i.summary),
    };
    const o = { maxRounds: 1, maxTokens: 420, temperature: 0.1, instructions: "", contextTokens: 1500 };
    await agent.send("My project is called Zephyr-42 and it is written in Rust. Explain in detail what a Rust lifetime is.", ev, o);
    await agent.send("Now explain in detail what the borrow checker does, with an example.", ev, o);
    text = "";
    await agent.send("What is my project called? Answer with just its name.", ev, o);
    const use = agent.usage(o);
    assert.ok(summaries.length >= 1, `summarized at least once: ${use.used}/${use.total} tokens, lengths ${agent.messages.map((m) => m.role[0] + m.content.length).join(" ")}`);
    assert.ok(agent.messages.some((m) => m.content.startsWith("(Summary of our earlier conversation")), "a summary message");
    assert.ok(/zephyr/i.test(text), `remembered through the summary: ${text}\nsummary: ${summaries.join(" | ")}`);
  });

  // Ask → answer with no model running: the app loads it by itself and the
  // stream says so before the answer.
  (process.env.NEUROSKILL_E2E_LLM ? test : test.skip)("Chat: a question with the model stopped loads it, then answers", async function () {
    this.timeout(600_000);
    const client = new DaemonClient(configFor(port), readToken());
    // The chat's model: the app's code model (beside Ask's, or the same).
    await client.post("/llm/role/stop?role=code", {});
    await client.post("/llm/server/stop", {});
    const preps: string[] = [];
    const phases: string[] = [];
    let text = "";
    const agent = new ChatAgent(client, undefined);
    await agent.send("Say hello in three words.", {
      delta: (t) => { text += t; },
      thinking: () => {},
      toolStart: () => {},
      toolEnd: () => {},
      approve: async () => false,
      messageEnd: () => {},
      prep: (p) => preps.push(p.phase),
      phase: (n) => phases.push(n),
    }, { maxRounds: 1, maxTokens: 256, temperature: 0.1, instructions: "" });
    assert.ok(preps.includes("loading"), `prep events: ${preps.join(", ") || "none"}`);
    assert.ok(phases.includes("prefill"), `phases: ${phases.join(", ")}`);
    assert.ok(text.trim().length > 0, "an answer");
    const status = await client.get<{ status?: string }>("/llm/role?role=code");
    assert.strictEqual(status?.status, "running");
  });

  // Code suggestions from the workspace's own code: no model needed.
  test("Code suggestions come from the workspace's own code", async function () {
    this.timeout(60_000);
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder);
    const client = new DaemonClient(configFor(port), readToken());
    const ask = async (before: string) => {
      const r = await client.stream("/suggest/code", { root: folder.uri.fsPath, path: "x.ts", language: "typescript", before, after: "" });
      return (await r.json()) as { completion?: string | null; source?: string };
    };
    const line = "const total = items.reduce((sum, item) => sum + item.price, 0);\n";
    await ask("const a = 1;\n"); // the first ask starts the index
    // Learned once built (a saved file): asked again until it has it.
    let got: { completion?: string | null; source?: string } = {};
    for (let i = 0; i < 40 && !got.completion; i++) {
      await client.post("/suggest/learn", { root: folder.uri.fsPath, language: "typescript", text: line.repeat(6) });
      got = await ask("const total = items.redu");
      if (!got.completion) await new Promise((r) => setTimeout(r, 500));
    }
    assert.strictEqual(got.source, "index");
    assert.strictEqual(got.completion, "ce((sum, item) => sum + item.price, 0);");
  });

  test("Commands run against the daemon without throwing", async () => {
    for (const cmd of ["neuroskill.reconnect", "neuroskill.showBrainStatus", "neuroskill.showReport", "neuroskill.bestTimeToCode"]) {
      await vscode.commands.executeCommand(cmd);
    }
  });
});
