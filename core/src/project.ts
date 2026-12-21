import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, resolve } from "node:path";

export interface ResolvedProject {
  id: string;
  machineId: string;
  name: string;
  rootPath: string;
  repoRemote: string | null;
  gitBranch: string | null;
}

function runGit(cwd: string, args: string[]): string | null {
  try {
    const out = execFileSync("git", args, {
      cwd,
      timeout: 1_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function sanitizeRemoteUrl(raw: string | null): string | null {
  if (!raw) return null;
  try {
    if (raw.includes("://")) {
      const parsed = new URL(raw);
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
  } catch {
    // Keep non-URL SSH remotes (e.g., git@github.com:org/repo.git) as-is.
  }
  return raw;
}

/**
 * Strip `file://` URI prefixes (decoded) so workspace paths from Antigravity
 * and other tools resolve identically to raw filesystem paths.
 */
export function normalizeWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return process.cwd();
  if (trimmed.startsWith("file://")) {
    try {
      const url = new URL(trimmed);
      return resolve(decodeURIComponent(url.pathname));
    } catch {
      return resolve(trimmed.slice("file://".length));
    }
  }
  return resolve(trimmed);
}

/**
 * Resolve project identity by Git repo root (collapsing subdirectories & worktrees),
 * falling back to resolved `cwd` outside Git repositories.
 */
export function resolveProject(cwd: string, machineId: string): ResolvedProject {
  const absCwd = normalizeWorkspacePath(cwd);
  let rootPath = absCwd;
  let gitBranch: string | null = null;
  let repoRemote: string | null = null;

  const topLevel = runGit(absCwd, ["rev-parse", "--show-toplevel"]);
  if (topLevel) {
    rootPath = resolve(topLevel);
    const commonDirRaw = runGit(absCwd, ["rev-parse", "--git-common-dir"]);
    if (commonDirRaw) {
      const commonDir = resolve(absCwd, commonDirRaw);
      if (basename(commonDir) === ".git") {
        rootPath = dirname(commonDir);
      }
    }
    const branch = runGit(absCwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branch && branch !== "HEAD") {
      gitBranch = branch;
    } else if (branch === "HEAD") {
      gitBranch = runGit(absCwd, ["rev-parse", "--short", "HEAD"]) ?? "detached";
    }
    repoRemote = sanitizeRemoteUrl(runGit(absCwd, ["config", "--get", "remote.origin.url"]));
  }

  const name = basename(rootPath) || rootPath;
  const id = createHash("sha256").update(`${machineId}:${rootPath}`).digest("hex").slice(0, 24);

  return {
    id,
    machineId,
    name,
    rootPath,
    repoRemote,
    gitBranch,
  };
}
