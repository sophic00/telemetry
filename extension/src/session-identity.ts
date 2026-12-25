import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_FILENAME_RE = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const ANY_UUID_FILENAME_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export function isPiUuidSessionId(value: string): boolean {
  return UUID_RE.test(value.trim());
}

/**
 * Derive the canonical telemetry session id for a Pi session.
 *
 * Normal Pi sessions and forks keep their UUID. Child/subagent sessions created
 * by pi-subagents use short per-parent ids like `sa-1`, which collide across
 * parents; namespace those under the parent session id.
 */
export function normalizePiSessionId(rawSessionId: string, parentSessionId: string | null): string {
  const raw = rawSessionId.trim();
  if (!raw) return raw;
  if (isPiUuidSessionId(raw)) return raw;
  if (parentSessionId) return `${parentSessionId}:sub:${raw}`;
  return raw;
}

export function extractPiSessionIdFromPath(filePath: string): string | null {
  const base = basename(filePath);
  const underscoreMatch = base.match(UUID_FILENAME_RE);
  if (underscoreMatch) return underscoreMatch[1];
  const anyMatch = base.match(ANY_UUID_FILENAME_RE);
  return anyMatch ? anyMatch[1] : null;
}

/**
 * Resolve a session header's `parentSession` value (normally a transcript path)
 * into the parent session id. Falls back to reading the parent file's header for
 * custom paths such as `.../run-0/session.jsonl`.
 */
export function resolvePiParentSessionId(headerParentSession: string | undefined | null): string | null {
  const raw = typeof headerParentSession === "string" ? headerParentSession.trim() : "";
  if (!raw) return null;
  if (!raw.includes("/") && !raw.includes("\\")) {
    return raw;
  }
  const fromName = extractPiSessionIdFromPath(raw);
  if (fromName) return fromName;
  try {
    const parentPath = resolve(raw);
    if (existsSync(parentPath)) {
      const firstLine = readFileSync(parentPath, "utf8").split(/\r?\n/, 1)[0];
      const parsed = JSON.parse(firstLine) as { id?: unknown };
      if (typeof parsed?.id === "string" && parsed.id.trim()) {
        return parsed.id.trim();
      }
    }
  } catch {
    // Ignore unreadable/malformed parent transcript.
  }
  return raw;
}

/**
 * True when `sessionFile` lives at `<parentDir>/<parentBase>/children/...`,
 * the layout pi-subagents uses for child transcripts. Forks live next to the
 * parent transcript, so they are not classified as subagents.
 */
export function isPiChildTranscriptPath(
  sessionFile: string | undefined | null,
  headerParentSession: string | undefined | null,
): boolean {
  if (!sessionFile || !headerParentSession) return false;
  const rawParent = headerParentSession.trim();
  if (!rawParent) return false;
  const parentFile = resolve(rawParent);
  const parentBase = basename(parentFile).replace(/\.jsonl$/i, "");
  const expectedDir = join(dirname(parentFile), parentBase, "children");
  const child = resolve(sessionFile);
  return child === expectedDir || child.startsWith(`${expectedDir}${sep}`);
}

export function isPiSubagent(options: {
  rawSessionId: string;
  headerParentSession?: string | null;
  sessionFile?: string | null;
  envChild?: string;
  envParentSession?: string;
}): boolean {
  if (options.envChild === "1" || options.envChild === "true") return true;
  if (options.envParentSession && options.envParentSession.trim()) return true;
  const parent = typeof options.headerParentSession === "string" ? options.headerParentSession.trim() : "";
  if (!parent) return false;
  if (isPiChildTranscriptPath(options.sessionFile, parent)) return true;
  return !isPiUuidSessionId(options.rawSessionId);
}
