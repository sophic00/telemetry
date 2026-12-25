import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLI_BIN_TARGET = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "agent-telemetry");
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const CLAUDE_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PermissionRequest",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "SessionEnd",
] as const;

export interface InstallResult {
  cliBin: string;
  claude?: { settingsPath: string; eventsAdded: number };
  antigravity?: { linkPath: string; target: string };
  opencode?: { linkPath: string; target: string };
  hermes?: { linkPath: string; target: string; enableAttempted: boolean; enabled: boolean };
}

function ensureSymlink(target: string, linkPath: string): void {
  mkdirSync(dirname(linkPath), { recursive: true });
  try {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink() && resolve(dirname(linkPath), readlinkSync(linkPath)) === target) {
      return;
    }
    rmSync(linkPath, { recursive: true, force: true });
  } catch {
    // Path does not exist yet.
  }
  symlinkSync(target, linkPath);
}

function mergeClaudeHooks(settingsPath: string, cliPath: string): number {
  mkdirSync(dirname(settingsPath), { recursive: true });
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      settings = parsed as Record<string, unknown>;
    }
  }

  const hooksObj =
    settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
      ? ({ ...(settings.hooks as Record<string, unknown>) })
      : {};

  let added = 0;
  for (const eventName of CLAUDE_EVENTS) {
    const cmd = `${cliPath} hook claude ${eventName}`;
    const existingList = Array.isArray(hooksObj[eventName]) ? [...(hooksObj[eventName] as unknown[])] : [];

    const alreadyPresent = existingList.some((entry) => {
      if (!entry || typeof entry !== "object") return false;
      const e = entry as { hooks?: unknown };
      if (!Array.isArray(e.hooks)) return false;
      return e.hooks.some(
        (h) => h && typeof h === "object" && (h as { command?: unknown }).command === cmd,
      );
    });

    if (!alreadyPresent) {
      const group: Record<string, unknown> = {
        hooks: [{ type: "command", command: cmd, timeout: 5 }],
      };
      if (eventName === "PreToolUse" || eventName === "PostToolUse" || eventName === "PostToolUseFailure" || eventName === "PermissionRequest") {
        group.matcher = "*";
      }
      existingList.push(group);
      added += 1;
    }
    hooksObj[eventName] = existingList;
  }

  settings.hooks = hooksObj;
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  return added;
}

function findHermesBinary(): string | null {
  const envBin = process.env.HERMES_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const pathHit = spawnSync("sh", ["-c", "command -v hermes"], { encoding: "utf8" });
  const found = pathHit.status === 0 ? pathHit.stdout.trim() : "";
  if (found && existsSync(found)) return found;
  const local = join(homedir(), ".local", "bin", "hermes");
  if (existsSync(local)) return local;
  const install = join(homedir(), ".hermes", "hermes-agent", ".hermes", "bin", "hermes");
  if (existsSync(install)) return install;
  return null;
}

function enableHermesPlugin(pluginName: string): { attempted: boolean; enabled: boolean } {
  const bin = findHermesBinary();
  if (!bin) return { attempted: false, enabled: false };
  const proc = spawnSync(bin, ["plugins", "enable", pluginName, "--no-allow-tool-override"], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, HERMES_ACCEPT_HOOKS: "1" },
  });
  return { attempted: true, enabled: proc.status === 0 };
}

export function installAdapters(opts: {
  claude: boolean;
  antigravity: boolean;
  opencode: boolean;
  hermes?: boolean;
}): InstallResult {
  const localBin = join(homedir(), ".local", "bin", "agent-telemetry");
  ensureSymlink(CLI_BIN_TARGET, localBin);

  const result: InstallResult = { cliBin: localBin };

  if (opts.claude) {
    const settingsPath = join(homedir(), ".claude", "settings.json");
    const eventsAdded = mergeClaudeHooks(settingsPath, localBin);
    result.claude = { settingsPath, eventsAdded };
  }

  if (opts.antigravity) {
    const target = join(REPO_ROOT, "adapters", "antigravity");
    const linkPath = join(homedir(), ".gemini", "config", "plugins", "telemetry");
    ensureSymlink(target, linkPath);
    result.antigravity = { linkPath, target };
  }

  if (opts.opencode) {
    const target = join(REPO_ROOT, "adapters", "opencode", "telemetry.js");
    const linkPath = join(homedir(), ".config", "opencode", "plugins", "telemetry.js");
    ensureSymlink(target, linkPath);
    result.opencode = { linkPath, target };
  }

  if (opts.hermes) {
    const target = join(REPO_ROOT, "adapters", "hermes");
    const linkPath = join(homedir(), ".hermes", "plugins", "agent-telemetry");
    ensureSymlink(target, linkPath);
    const enable = enableHermesPlugin("agent-telemetry");
    result.hermes = {
      linkPath,
      target,
      enableAttempted: enable.attempted,
      enabled: enable.enabled,
    };
  }

  return result;
}
