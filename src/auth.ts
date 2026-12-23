import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Where the NeuroSkill app writes the bearer token for its local server —
 * the same rules as the app (skill-daemon-common `paths::token_path`):
 * `SKILL_DAEMON_CONFIG_ROOT` if set, else `<config dir>/skill/daemon`.
 */
export function tokenPath(): string {
  const root = process.env.SKILL_DAEMON_CONFIG_ROOT;
  if (root) return path.join(root, "auth.token");
  const configDir =
    process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support")
      : process.platform === "win32"
        ? process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming")
        : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(configDir, "skill", "daemon", "auth.token");
}

/** The app's current token, or undefined while the app has not written one. */
export function readAuthToken(): string | undefined {
  try {
    return fs.readFileSync(tokenPath(), "utf-8").trim() || undefined;
  } catch {
    return undefined;
  }
}
