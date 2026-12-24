import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { runTests } from "@vscode/test-electron";

/**
 * With NEUROSKILL_E2E_PORT set, also run the live-daemon suite: open a
 * throwaway workspace whose settings point the extension at that daemon.
 * The daemon's token is read from $HOME, so give both the same HOME:
 *
 *   HOME=/tmp/skillhome SKILL_DAEMON_ADDR=127.0.0.1:18555 skill-daemon &
 *   HOME=/tmp/skillhome NEUROSKILL_E2E_PORT=18555 npm test
 */
function e2eWorkspace(port: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neuroskill-e2e-"));
  fs.mkdirSync(path.join(dir, ".vscode"));
  fs.writeFileSync(
    path.join(dir, ".vscode", "settings.json"),
    JSON.stringify({ "neuroskill.daemonPort": Number(port), "neuroskill.batchIntervalMs": 500 }, null, 2),
  );
  fs.writeFileSync(path.join(dir, "sample.ts"), "export const sample = 0;\n");
  return dir;
}

async function main() {
  try {
    const extensionDevelopmentPath = path.resolve(__dirname, "../../");
    const extensionTestsPath = path.resolve(__dirname, "./suite/index");

    const e2ePort = process.env.NEUROSKILL_E2E_PORT;
    const workspace = e2ePort ? e2eWorkspace(e2ePort) : undefined;
    process.on("exit", () => {
      if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
    });
    await runTests({
      extensionDevelopmentPath,
      extensionTestsPath,
      extensionTestsEnv: e2ePort
        ? { NEUROSKILL_E2E_PORT: e2ePort, ...(process.env.NEUROSKILL_E2E_LLM ? { NEUROSKILL_E2E_LLM: "1" } : {}) }
        : undefined,
      launchArgs: [
        ...(workspace ? [workspace] : []),
        "--disable-extensions",  // disable other extensions to isolate tests
        "--disable-gpu",         // no GPU needed for tests
        // Keep Electron's safe-storage key in memory: the downloaded VS Code
        // otherwise asks macOS for keychain access ("Code Safe Storage").
        "--use-mock-keychain",
      ],
    });
  } catch (err) {
    console.error("Failed to run tests:", err);
    process.exit(1);
  }
}

main();
