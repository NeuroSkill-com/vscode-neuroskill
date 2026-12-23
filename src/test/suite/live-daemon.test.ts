import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { tokenPath } from "../../auth";
import { getConfig, type Config } from "../../config";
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
    // A stand-in for the webview VS Code hands the provider: it keeps the HTML.
    const view = {
      webview: { html: "", options: {}, asWebviewUri: (u: vscode.Uri) => u, cspSource: "" },
      onDidDispose: () => ({ dispose() {} }),
    };
    sidebar.resolveWebviewView(view as unknown as vscode.WebviewView, {} as vscode.WebviewViewResolveContext, {} as vscode.CancellationToken);
    for (let i = 0; i < 20; i++) {
      const html = view.webview.html;
      if (html && !html.includes(tr("sidebar.connecting"))) break;
      await sleep(500);
    }
    sidebar.dispose();
    const html = view.webview.html;
    assert.ok(!html.includes(tr("sidebar.disconnected")), "not the disconnected page");
    assert.ok(!html.includes(tr("sidebar.connecting")), "not still loading");
    const shots = process.env.NEUROSKILL_E2E_SHOTS;
    if (shots) {
      // The preview stylesheet stands in for VS Code's theme variables.
      const css = vscode.Uri.joinPath(ext.extensionUri, "media", "preview", "_styles.css").toString();
      fs.writeFileSync(path.join(shots, "sidebar.html"), html.replace("<head>", `<head><link rel="stylesheet" href="${css}">`));
    }
  });

  test("Commands run against the daemon without throwing", async () => {
    for (const cmd of ["neuroskill.reconnect", "neuroskill.showBrainStatus", "neuroskill.showReport", "neuroskill.bestTimeToCode"]) {
      await vscode.commands.executeCommand(cmd);
    }
  });
});
