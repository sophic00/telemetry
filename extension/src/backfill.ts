import { spawn } from "node:child_process";
import { createReadStream, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveAgentDir } from "./config.ts";
import { TelemetryDb, type LlmCallRow } from "./db.ts";
import type { SessionHeader, Usage, UsageEntry, UserMessage } from "./pi-types.ts";
import { resolveProject, type ResolvedProject } from "./project.ts";
import {
  normalizePiSessionId,
  resolvePiParentSessionId,
} from "./session-identity.ts";
import { splitRunAcrossMidnights, toLocalDate } from "./time.ts";

export interface BackfillOptions {
  dbPath: string;
  machineId: string;
  sessionsDir: string;
  archiveDir?: string | null;
  dryRun?: boolean;
  /** Rescan and incrementally import sessions previously created by backfill. */
  refreshBackfilled?: boolean;
}

export interface BackfillStats {
  sessionFilesFound: number;
  archivedFilesFound: number;
  skippedExistingSessions: number;
  skippedNonSessionJsonls: number;
  importedSessions: number;
  refreshedSessions: number;
  forkedSessions: number;
  subagentSessions: number;
  dedupedForkEntries: number;
  projectsUpserted: number;
  promptsInserted: number;
  llmCallsInserted: number;
  toolCallsInserted: number;
  agentRunsInserted: number;
  slicesInserted: number;
  eventsInserted: number;
  badLines: number;
  errors: string[];
}

interface SessionCandidate {
  key: string;
  source:
    | { kind: "file"; path: string }
    | { kind: "archive"; archivePath: string; memberPath: string };
  header: SessionHeader;
  startedAtMs: number;
  sessionId: string;
  parentSessionId: string | null;
}

interface ToolCallMeta {
  name: string;
  parentToolCallId: string | null;
}

interface RunBoundaryEvent {
  role: "user" | "assistant" | "toolResult" | "wake";
  startMs: number;
  endMs: number;
  stopReason?: string;
}

interface InheritedSet {
  entryIds: Set<string>;
  responseIds: Set<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isUsageLike(value: unknown): value is Usage {
  if (!isRecord(value)) return false;
  return (
    typeof value.input === "number" &&
    typeof value.output === "number" &&
    typeof value.totalTokens === "number"
  );
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(raw);
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return Math.round(parsed);
  }
  return fallbackMs;
}

function countUserMessageStats(msg: UserMessage): { charCount: number; imageCount: number } {
  if (typeof msg.content === "string") {
    return { charCount: msg.content.length, imageCount: 0 };
  }
  if (!Array.isArray(msg.content)) {
    return { charCount: 0, imageCount: 0 };
  }
  let charCount = 0;
  let imageCount = 0;
  for (const part of msg.content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      charCount += part.text.length;
    } else if (part.type === "image") {
      imageCount += 1;
    }
  }
  return { charCount, imageCount };
}

function buildLlmCallRow(params: {
  id: string;
  machineId: string;
  sessionId: string;
  source: string;
  provider: string;
  modelId: string;
  selectedModel: string | null;
  thinkingLevel: string | null;
  stopReason: string | null;
  usage: Usage;
  durationMs: number | null;
  deduped: number;
  createdAtMs: number;
}): LlmCallRow {
  const cost = params.usage.cost ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  };
  return {
    id: params.id,
    machine_id: params.machineId,
    session_id: params.sessionId,
    local_date: toLocalDate(params.createdAtMs),
    source: params.source,
    provider: params.provider || "unknown",
    model_id: params.modelId || "unknown",
    selected_model: params.selectedModel,
    thinking_level: params.thinkingLevel,
    stop_reason: params.stopReason,
    input_tokens: Math.max(0, Math.round(params.usage.input ?? 0)),
    // Pi's `output` already includes `reasoning` tokens; never add reasoning on top.
    output_tokens: Math.max(0, Math.round(params.usage.output ?? 0)),
    cache_read_tokens: Math.max(0, Math.round(params.usage.cacheRead ?? 0)),
    cache_write_tokens: Math.max(0, Math.round(params.usage.cacheWrite ?? 0)),
    reasoning_tokens: Math.max(0, Math.round(params.usage.reasoning ?? 0)),
    total_tokens: Math.max(0, Math.round(params.usage.totalTokens ?? 0)),
    cost_input: Number(cost.input ?? 0) || 0,
    cost_output: Number(cost.output ?? 0) || 0,
    cost_cache_read: Number(cost.cacheRead ?? 0) || 0,
    cost_cache_write: Number(cost.cacheWrite ?? 0) || 0,
    cost_total: Number(cost.total ?? 0) || 0,
    cost_from_provider: cost.totalFromProvider ? 1 : 0,
    duration_ms: params.durationMs,
    deduped: params.deduped,
    created_at_ms: params.createdAtMs,
  };
}

/**
 * Split strictly on `\n` (stripping a single trailing `\r`).
 * Do not use `node:readline`, which splits on bare `\r` inside JSON string values.
 */
async function forEachJsonlLine(
  stream: AsyncIterable<string | Buffer>,
  onLine: (line: string) => void | boolean | Promise<void | boolean>,
): Promise<void> {
  let buf = "";
  for await (const chunk of stream) {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) {
        const stop = await onLine(line);
        if (stop === false) return;
      }
    }
  }
  if (buf.length > 0) {
    if (buf.endsWith("\r")) buf = buf.slice(0, -1);
    if (buf.length > 0) await onLine(buf);
  }
}

function walkFiles(dir: string, predicate: (filePath: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (entry.isFile() && predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function runProcessLines(cmd: string, args: string[]): Promise<string[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    proc.stdout.on("data", (c: Buffer) => chunks.push(c));
    proc.stderr.on("data", (c: Buffer) => errChunks.push(c));
    proc.on("error", rejectPromise);
    proc.on("close", (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`${cmd} exited ${code}: ${Buffer.concat(errChunks).toString("utf8").trim()}`));
        return;
      }
      const lines = Buffer.concat(chunks)
        .toString("utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      resolvePromise(lines);
    });
  });
}

async function readFirstJsonLineFromSource(
  source: SessionCandidate["source"],
): Promise<Record<string, unknown> | null> {
  if (source.kind === "file") {
    const stream = createReadStream(source.path, { encoding: "utf8" });
    let first: Record<string, unknown> | null = null;
    try {
      await forEachJsonlLine(stream, (line) => {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (isRecord(parsed)) first = parsed;
        } catch {
          first = null;
        }
        return false;
      });
    } finally {
      stream.destroy();
    }
    return first;
  }

  const proc = spawn("tar", ["--zstd", "-xOf", source.archivePath, source.memberPath], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  proc.stdout.setEncoding("utf8");
  let first: Record<string, unknown> | null = null;
  try {
    await forEachJsonlLine(proc.stdout, (line) => {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (isRecord(parsed)) first = parsed;
      } catch {
        first = null;
      }
      return false;
    });
  } finally {
    proc.stdout.destroy();
    proc.kill();
    await new Promise<void>((r) => proc.once("close", () => r()));
  }
  return first;
}

async function streamSourceLines(
  source: SessionCandidate["source"],
  onLine: (line: string) => void,
): Promise<void> {
  if (source.kind === "file") {
    const stream = createReadStream(source.path, { encoding: "utf8" });
    await forEachJsonlLine(stream, onLine);
    return;
  }

  const proc = spawn("tar", ["--zstd", "-xOf", source.archivePath, source.memberPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.setEncoding("utf8");
  const errChunks: Buffer[] = [];
  proc.stderr.on("data", (c: Buffer) => errChunks.push(c));
  const closePromise = new Promise<number | null>((resolvePromise, rejectPromise) => {
    proc.once("error", rejectPromise);
    proc.once("close", resolvePromise);
  });
  await forEachJsonlLine(proc.stdout, onLine);
  const code = await closePromise;
  if (code !== 0) {
    throw new Error(
      `tar --zstd -xOf failed (${code}) for ${source.memberPath}: ${Buffer.concat(errChunks).toString("utf8").trim()}`,
    );
  }
}

function loadExistingSessionIds(dbPath: string): Set<string> {
  if (!existsSync(dbPath)) return new Set();
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = ro
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
      .get();
    if (!hasTable) return new Set();
    const rows = ro.prepare("SELECT id FROM sessions").all() as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  } finally {
    ro.close();
  }
}

function loadBackfillOwnedSessionIds(db: TelemetryDb): Set<string> {
  const rows = db.db
    .prepare(
      `SELECT s.id AS id
       FROM sessions s
       WHERE (
         EXISTS (SELECT 1 FROM prompts p WHERE p.session_id = s.id AND p.id LIKE 'backfill:%')
         OR EXISTS (SELECT 1 FROM llm_calls l WHERE l.session_id = s.id AND l.id LIKE 'backfill:%')
       )
       AND NOT EXISTS (SELECT 1 FROM prompts p WHERE p.session_id = s.id AND p.id NOT LIKE 'backfill:%')
       AND NOT EXISTS (
         SELECT 1 FROM llm_calls l
         WHERE l.session_id = s.id AND l.source = 'assistant' AND l.id NOT LIKE 'backfill:%'
       )`,
    )
    .all() as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

function countSessionRows(
  db: TelemetryDb,
  table: "prompts" | "llm_calls" | "tool_calls" | "telemetry_events" | "agent_runs",
  sessionId: string,
): number {
  const row = db.db
    .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE session_id = ?`)
    .get(sessionId) as { cnt: number };
  return row.cnt;
}

function orderCandidatesParentsFirst(candidates: SessionCandidate[]): SessionCandidate[] {
  const byId = new Map<string, SessionCandidate>();
  for (const c of candidates) byId.set(c.sessionId, c);

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: SessionCandidate[] = [];

  const visit = (c: SessionCandidate) => {
    if (visited.has(c.sessionId) || visiting.has(c.sessionId)) return;
    visiting.add(c.sessionId);
    if (c.parentSessionId) {
      const parent = byId.get(c.parentSessionId);
      if (parent) visit(parent);
    }
    visiting.delete(c.sessionId);
    visited.add(c.sessionId);
    ordered.push(c);
  };

  const sorted = [...candidates].sort(
    (a, b) => a.startedAtMs - b.startedAtMs || a.sessionId.localeCompare(b.sessionId),
  );
  for (const c of sorted) visit(c);
  return ordered;
}

function reconstructRuns(events: RunBoundaryEvent[]): Array<{
  startMs: number;
  endMs: number;
  status: "completed" | "aborted";
}> {
  const runs: Array<{ startMs: number; endMs: number; status: "completed" | "aborted" }> = [];
  let curStart: number | null = null;
  let curEnd: number | null = null;
  let lastStopReason: string | undefined;

  const flush = () => {
    if (curStart !== null && curEnd !== null) {
      runs.push({
        startMs: curStart,
        endMs: Math.max(curStart, curEnd),
        status: lastStopReason === "aborted" ? "aborted" : "completed",
      });
    }
    curStart = null;
    curEnd = null;
    lastStopReason = undefined;
  };

  for (const ev of events) {
    if (ev.role === "user") {
      flush();
      curStart = ev.startMs;
      curEnd = ev.endMs;
      continue;
    }
    if (ev.role === "wake") {
      flush();
      continue;
    }
    if (curStart === null) {
      curStart = ev.startMs;
    }
    curEnd = Math.max(curEnd ?? ev.endMs, ev.endMs);
    if (ev.role === "assistant" && ev.stopReason) {
      lastStopReason = ev.stopReason;
    }
  }
  flush();
  return runs;
}

export async function backfillSessions(options: BackfillOptions): Promise<BackfillStats> {
  const dryRun = Boolean(options.dryRun);
  const stats: BackfillStats = {
    sessionFilesFound: 0,
    archivedFilesFound: 0,
    skippedExistingSessions: 0,
    skippedNonSessionJsonls: 0,
    importedSessions: 0,
    refreshedSessions: 0,
    forkedSessions: 0,
    subagentSessions: 0,
    dedupedForkEntries: 0,
    projectsUpserted: 0,
    promptsInserted: 0,
    llmCallsInserted: 0,
    toolCallsInserted: 0,
    agentRunsInserted: 0,
    slicesInserted: 0,
    eventsInserted: 0,
    badLines: 0,
    errors: [],
  };

  const jsonlPaths = walkFiles(options.sessionsDir, (p) => p.endsWith(".jsonl")).sort();
  const candidates: SessionCandidate[] = [];
  const filePathToCandidate = new Map<string, SessionCandidate>();

  for (const filePath of jsonlPaths) {
    const first = await readFirstJsonLineFromSource({ kind: "file", path: filePath });
    if (!first || first.type !== "session" || typeof first.id !== "string" || first.id.length === 0) {
      stats.skippedNonSessionJsonls += 1;
      continue;
    }
    stats.sessionFilesFound += 1;
    const header = first as unknown as SessionHeader;
    const candidate: SessionCandidate = {
      key: filePath,
      source: { kind: "file", path: filePath },
      header,
      startedAtMs: parseTimestampMs(header.timestamp, 0),
      sessionId: header.id,
      parentSessionId: null,
    };
    candidates.push(candidate);
    filePathToCandidate.set(resolve(filePath), candidate);
  }

  if (options.archiveDir && existsSync(options.archiveDir)) {
    const archives = walkFiles(options.archiveDir, (p) => p.endsWith(".tar.zst")).sort();
    for (const archivePath of archives) {
      try {
        const members = await runProcessLines("tar", ["--zstd", "-tf", archivePath]);
        for (const memberPath of members) {
          if (!memberPath.endsWith(".jsonl")) continue;
          const src: SessionCandidate["source"] = { kind: "archive", archivePath, memberPath };
          const first = await readFirstJsonLineFromSource(src);
          if (!first || first.type !== "session" || typeof first.id !== "string" || first.id.length === 0) {
            continue;
          }
          stats.archivedFilesFound += 1;
          const header = first as unknown as SessionHeader;
          candidates.push({
            key: `${archivePath}:${memberPath}`,
            source: src,
            header,
            startedAtMs: parseTimestampMs(header.timestamp, 0),
            sessionId: header.id,
            parentSessionId: null,
          });
        }
      } catch (err) {
        stats.errors.push(`archive ${archivePath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Resolve parentSession paths -> effective parent ids, then derive canonical ids
  // (namespacing duplicate short subagent run ids like `sa-1` under their parent).
  const effectiveIdCache = new Map<SessionCandidate, string>();
  const resolving = new Set<SessionCandidate>();
  const resolveCandidateId = (candidate: SessionCandidate): string => {
    const cached = effectiveIdCache.get(candidate);
    if (cached) return cached;
    if (resolving.has(candidate)) return candidate.header.id;
    resolving.add(candidate);

    let parentId: string | null = null;
    const rawParent =
      typeof candidate.header.parentSession === "string" ? candidate.header.parentSession.trim() : "";
    if (rawParent) {
      const parentCandidate =
        candidate.source.kind === "file" ? filePathToCandidate.get(resolve(rawParent)) : undefined;
      if (parentCandidate && parentCandidate !== candidate) {
        parentId = resolveCandidateId(parentCandidate);
      } else {
        parentId = resolvePiParentSessionId(rawParent);
      }
      if (parentId === candidate.header.id) parentId = null;
    }
    candidate.parentSessionId = parentId;
    const sessionId = normalizePiSessionId(candidate.header.id, parentId);
    candidate.sessionId = sessionId;
    effectiveIdCache.set(candidate, sessionId);
    resolving.delete(candidate);
    return sessionId;
  };

  for (const candidate of candidates) resolveCandidateId(candidate);

  const uniqueCandidates: SessionCandidate[] = [];
  const seenSessionIds = new Set<string>();
  for (const candidate of candidates) {
    if (seenSessionIds.has(candidate.sessionId)) continue;
    seenSessionIds.add(candidate.sessionId);
    uniqueCandidates.push(candidate);
  }

  const referencedParentIds = new Set<string>();
  for (const c of uniqueCandidates) {
    if (c.parentSessionId) referencedParentIds.add(c.parentSessionId);
  }

  const ordered = orderCandidatesParentsFirst(uniqueCandidates);
  const existingSessionIds = dryRun ? loadExistingSessionIds(options.dbPath) : new Set<string>();
  const db = dryRun ? null : new TelemetryDb(options.dbPath);
  const backfillOwnedSessionIds = db ? loadBackfillOwnedSessionIds(db) : new Set<string>();

  if (db) {
    const rows = db.db.prepare("SELECT id FROM sessions").all() as Array<{ id: string }>;
    for (const r of rows) existingSessionIds.add(r.id);
  }

  const projectCache = new Map<string, ResolvedProject>();
  const upsertedProjectIds = new Set<string>();
  const inheritedBySessionId = new Map<string, InheritedSet>();

  const resolveProjectCached = (cwd: string): ResolvedProject => {
    const key = resolve(cwd || process.cwd());
    let cached = projectCache.get(key);
    if (!cached) {
      cached = resolveProject(key, options.machineId);
      projectCache.set(key, cached);
    }
    return cached;
  };

  try {
    for (const candidate of ordered) {
      const sessionId = candidate.sessionId;
      const alreadyInDb = existingSessionIds.has(sessionId);
      const isReferencedParent = referencedParentIds.has(sessionId);
      const isRefresh = Boolean(
        !dryRun && alreadyInDb && options.refreshBackfilled && backfillOwnedSessionIds.has(sessionId),
      );

      // Live-recorded sessions stay untouched so we never double-count random-UUID live rows
      // or overwrite richer live tool_calls. Backfill-owned sessions can be rescanned
      // incrementally (active pi-swarm transcripts keep growing).
      if (alreadyInDb && !isRefresh) stats.skippedExistingSessions += 1;
      if (alreadyInDb && !isReferencedParent && !isRefresh) continue;

      const parentInherited = candidate.parentSessionId
        ? inheritedBySessionId.get(candidate.parentSessionId)
        : undefined;
      const trackForChildren = isReferencedParent;
      const ownEntryIds = trackForChildren ? new Set<string>() : null;
      const ownResponseIds = trackForChildren ? new Set<string>() : null;

      let sessionName: string | null = null;
      let startedAtMs = candidate.startedAtMs;
      let endedAtMs = candidate.startedAtMs;
      let currentProvider = "unknown";
      let currentModel = "unknown";
      let currentThinkingLevel: string | null = null;
      let sawOverlapWithParent = false;

      const toolCallMeta = new Map<string, ToolCallMeta>();
      const promptsToInsert: Array<Parameters<TelemetryDb["insertPrompt"]>[0]> = [];
      const llmCallsToInsert: LlmCallRow[] = [];
      const toolCallsToInsert: Array<Parameters<TelemetryDb["insertToolCall"]>[0]> = [];
      const eventsToInsert: Array<Parameters<TelemetryDb["insertTelemetryEvent"]>[0]> = [];
      const runEvents: RunBoundaryEvent[] = [];

      let firstLine = true;
      await streamSourceLines(candidate.source, (line) => {
        let obj: unknown;
        try {
          obj = JSON.parse(line);
        } catch {
          stats.badLines += 1;
          return;
        }
        if (!isRecord(obj)) return;
        if (firstLine) {
          firstLine = false;
          if (obj.type === "session") return;
        }

        const entryId = typeof obj.id === "string" ? obj.id : "";
        const entryTs = parseTimestampMs(obj.timestamp, endedAtMs || startedAtMs);
        if (startedAtMs === 0 && entryTs > 0) startedAtMs = entryTs;

        if (obj.type === "session_info" && typeof obj.name === "string" && obj.name.trim()) {
          sessionName = obj.name.trim();
        } else if (obj.type === "model_change") {
          if (typeof obj.provider === "string" && obj.provider) currentProvider = obj.provider;
          if (typeof obj.modelId === "string" && obj.modelId) currentModel = obj.modelId;
        } else if (obj.type === "thinking_level_change") {
          if (typeof obj.thinkingLevel === "string" && obj.thinkingLevel) {
            currentThinkingLevel = obj.thinkingLevel;
          }
        }

        if (entryId && ownEntryIds) ownEntryIds.add(entryId);

        const msg = obj.type === "message" && isRecord(obj.message) ? obj.message : null;
        const responseId =
          msg && msg.role === "assistant" && typeof msg.responseId === "string" && msg.responseId.length > 0
            ? msg.responseId
            : null;
        if (responseId && ownResponseIds) ownResponseIds.add(responseId);

        // Always index toolCall metadata even on inherited messages so later toolResults resolve cleanly.
        if (msg && msg.role === "assistant" && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string") {
              toolCallMeta.set(part.id, {
                name: typeof part.name === "string" ? part.name : "unknown",
                parentToolCallId:
                  typeof part.parentToolCallId === "string" ? part.parentToolCallId : null,
              });
            }
          }
        }

        // Deduplicate entries copied from a parent session by `/fork`.
        if (
          parentInherited &&
          ((entryId && parentInherited.entryIds.has(entryId)) ||
            (responseId && parentInherited.responseIds.has(responseId)))
        ) {
          sawOverlapWithParent = true;
          if (!alreadyInDb) stats.dedupedForkEntries += 1;
          return;
        }

        if (entryTs > endedAtMs) endedAtMs = entryTs;
        if (alreadyInDb && !isRefresh) return;

        if (obj.type === "custom_message") {
          const ct = typeof obj.customType === "string" ? obj.customType : "";
          if (ct === "bg-job-done" || ct.startsWith("subagent-")) {
            runEvents.push({ role: "wake", startMs: entryTs, endMs: entryTs });
          }
          return;
        }

        if (obj.type === "compaction") {
          const evtId = `compact_evt:${sessionId}:${entryId || entryTs}`;
          eventsToInsert.push({
            id: evtId,
            machine_id: options.machineId,
            session_id: sessionId,
            local_date: toLocalDate(entryTs),
            event_type: "compaction",
            metadata_json: JSON.stringify({
              tokensBefore: typeof obj.tokensBefore === "number" ? obj.tokensBefore : null,
              fromHook: Boolean(obj.fromHook),
            }),
            created_at_ms: entryTs,
          });
          if (isUsageLike(obj.usage)) {
            llmCallsToInsert.push(
              buildLlmCallRow({
                id: `compact:${sessionId}:${entryId || entryTs}`,
                machineId: options.machineId,
                sessionId,
                source: "compaction",
                provider: currentProvider,
                modelId: currentModel,
                selectedModel: currentModel !== "unknown" ? currentModel : null,
                thinkingLevel: currentThinkingLevel,
                stopReason: null,
                usage: obj.usage,
                durationMs: null,
                deduped: 0,
                createdAtMs: entryTs,
              }),
            );
          }
          return;
        }

        if (obj.type === "branch_summary") {
          if (isUsageLike(obj.usage)) {
            llmCallsToInsert.push(
              buildLlmCallRow({
                id: `tree:${sessionId}:${entryId || entryTs}`,
                machineId: options.machineId,
                sessionId,
                source: "branch_summary",
                provider: currentProvider,
                modelId: currentModel,
                selectedModel: currentModel !== "unknown" ? currentModel : null,
                thinkingLevel: currentThinkingLevel,
                stopReason: null,
                usage: obj.usage,
                durationMs: null,
                deduped: 0,
                createdAtMs: entryTs,
              }),
            );
          }
          return;
        }

        if (obj.type === "usage") {
          const ue = obj as unknown as UsageEntry;
          if (!isUsageLike(ue.usage)) return;
          const deduped =
            ue.kind === "subagent" && db?.hasChildSessionLlmCalls(sessionId) ? 1 : 0;
          llmCallsToInsert.push(
            buildLlmCallRow({
              id: `usage:${sessionId}:${ue.id || entryTs}`,
              machineId: options.machineId,
              sessionId,
              source: `usage_entry:${ue.kind || "unknown"}`,
              provider: ue.provider,
              modelId: ue.model,
              selectedModel: null,
              thinkingLevel: null,
              stopReason: null,
              usage: ue.usage,
              durationMs: null,
              deduped,
              createdAtMs: entryTs,
            }),
          );
          return;
        }

        if (!msg) return;
        const msgTs = parseTimestampMs(msg.timestamp, entryTs);

        if (msg.role === "user") {
          const userMsg = msg as unknown as UserMessage;
          const { charCount, imageCount } = countUserMessageStats(userMsg);
          promptsToInsert.push({
            id: `backfill:prompt:${sessionId}:${entryId || msgTs}`,
            machine_id: options.machineId,
            session_id: sessionId,
            local_date: toLocalDate(msgTs),
            source: "backfill",
            delivery_mode: "normal",
            char_count: charCount,
            image_count: imageCount,
            created_at_ms: msgTs,
          });
          const endMs = Math.max(entryTs, msgTs);
          if (endMs > endedAtMs) endedAtMs = endMs;
          runEvents.push({ role: "user", startMs: msgTs, endMs });
          return;
        }

        if (msg.role === "assistant") {
          const provider = typeof msg.provider === "string" && msg.provider ? msg.provider : currentProvider;
          const selectedModel = typeof msg.model === "string" && msg.model ? msg.model : currentModel;
          const responseModel =
            typeof msg.responseModel === "string" && msg.responseModel ? msg.responseModel : selectedModel;
          const thinkingLevel =
            typeof msg.thinkingLevel === "string" && msg.thinkingLevel
              ? msg.thinkingLevel
              : currentThinkingLevel;
          const durationMs =
            typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs)
              ? Math.max(0, Math.round(msg.durationMs))
              : null;
          const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : null;

          if (provider) currentProvider = provider;
          if (selectedModel) currentModel = selectedModel;
          if (thinkingLevel) currentThinkingLevel = thinkingLevel;

          if (isUsageLike(msg.usage)) {
            llmCallsToInsert.push(
              buildLlmCallRow({
                id: `backfill:assistant:${sessionId}:${entryId || msgTs}`,
                machineId: options.machineId,
                sessionId,
                source: "assistant",
                provider,
                modelId: responseModel,
                selectedModel: selectedModel !== "unknown" ? selectedModel : null,
                thinkingLevel,
                stopReason,
                usage: msg.usage,
                durationMs,
                deduped: 0,
                createdAtMs: msgTs,
              }),
            );
          }

          const endMs = Math.max(entryTs, msgTs + (durationMs ?? 0));
          if (endMs > endedAtMs) endedAtMs = endMs;
          runEvents.push({
            role: "assistant",
            startMs: msgTs,
            endMs,
            stopReason: stopReason ?? undefined,
          });
          return;
        }

        if (msg.role === "toolResult") {
          const toolCallId =
            typeof msg.toolCallId === "string" && msg.toolCallId.length > 0
              ? msg.toolCallId
              : entryId || String(msgTs);
          const meta = toolCallMeta.get(toolCallId);
          const toolName =
            typeof msg.toolName === "string" && msg.toolName.length > 0
              ? msg.toolName
              : meta?.name ?? "unknown";
          const durationMs =
            typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs)
              ? Math.max(0, Math.round(msg.durationMs))
              : null;

          toolCallsToInsert.push({
            id: `${sessionId}:${toolCallId}`,
            machine_id: options.machineId,
            session_id: sessionId,
            local_date: toLocalDate(msgTs),
            tool_call_id: toolCallId,
            parent_tool_call_id: meta?.parentToolCallId ?? null,
            tool_name: toolName,
            duration_ms: durationMs,
            is_error: msg.isError ? 1 : 0,
            blocked: 0,
            created_at_ms: msgTs,
          });

          if (isUsageLike(msg.usage)) {
            llmCallsToInsert.push(
              buildLlmCallRow({
                id: `tool:${sessionId}:${toolCallId}`,
                machineId: options.machineId,
                sessionId,
                source: "tool_result",
                provider: currentProvider !== "unknown" ? currentProvider : "tool",
                modelId: currentModel !== "unknown" ? currentModel : "tool",
                selectedModel: currentModel !== "unknown" ? currentModel : null,
                thinkingLevel: currentThinkingLevel,
                stopReason: null,
                usage: msg.usage,
                durationMs: null,
                deduped: 0,
                createdAtMs: msgTs,
              }),
            );
          }

          const endMs = Math.max(entryTs, msgTs);
          if (endMs > endedAtMs) endedAtMs = endMs;
          runEvents.push({ role: "toolResult", startMs: msgTs, endMs });
        }
      });

      if (trackForChildren && ownEntryIds && ownResponseIds) {
        const unionEntries = new Set<string>(ownEntryIds);
        const unionResponses = new Set<string>(ownResponseIds);
        if (parentInherited) {
          for (const id of parentInherited.entryIds) unionEntries.add(id);
          for (const id of parentInherited.responseIds) unionResponses.add(id);
        }
        inheritedBySessionId.set(sessionId, {
          entryIds: unionEntries,
          responseIds: unionResponses,
        });
      }

      if (alreadyInDb && !isRefresh) continue;

      const isFork = Boolean(candidate.parentSessionId && sawOverlapWithParent);
      const isSubagent = Boolean(candidate.parentSessionId && !sawOverlapWithParent);
      if (!isRefresh) {
        if (isFork) stats.forkedSessions += 1;
        if (isSubagent) stats.subagentSessions += 1;
      }

      const safeStart = startedAtMs;
      const safeEnd = Math.max(safeStart, endedAtMs);
      const runs = reconstructRuns(runEvents);
      const project = resolveProjectCached(candidate.header.cwd || "");
      const beforeCounts = isRefresh && db
        ? {
            prompts: countSessionRows(db, "prompts", sessionId),
            llmCalls: countSessionRows(db, "llm_calls", sessionId),
            toolCalls: countSessionRows(db, "tool_calls", sessionId),
            events: countSessionRows(db, "telemetry_events", sessionId),
            runs: countSessionRows(db, "agent_runs", sessionId),
          }
        : null;

      if (!upsertedProjectIds.has(project.id)) {
        upsertedProjectIds.add(project.id);
        if (!isRefresh) stats.projectsUpserted += 1;
      }

      if (db) {
        db.db.exec("BEGIN IMMEDIATE");
        try {
          db.upsertProject({
            id: project.id,
            machine_id: options.machineId,
            name: project.name,
            root_path: project.rootPath,
            repo_remote: project.repoRemote,
            created_at_ms: safeStart,
            updated_at_ms: safeEnd,
          });

          db.upsertSession({
            id: sessionId,
            machine_id: options.machineId,
            project_id: project.id,
            agent: "pi",
            mode: isSubagent ? "print" : "tui",
            git_branch: project.gitBranch,
            session_name: sessionName,
            is_subagent: isSubagent ? 1 : 0,
            parent_session_id: candidate.parentSessionId,
            is_ephemeral: 0,
            started_at_ms: safeStart,
            ended_at_ms: safeEnd,
            updated_at_ms: safeEnd,
          });

          for (const p of promptsToInsert) db.insertPrompt(p);
          for (const l of llmCallsToInsert) db.insertLlmCall(l);
          for (const t of toolCallsToInsert) db.insertToolCall(t);
          for (const e of eventsToInsert) db.insertTelemetryEvent(e);

          for (let i = 0; i < runs.length; i++) {
            const r = runs[i];
            const runId = `backfill:run:${sessionId}:${i}`;
            const slices = splitRunAcrossMidnights(r.startMs, r.endMs);
            const activeMs = slices.reduce((sum, s) => sum + s.activeMs, 0);
            db.upsertAgentRun({
              id: runId,
              machine_id: options.machineId,
              session_id: sessionId,
              pid: null,
              status: r.status,
              started_at_ms: r.startMs,
              ended_at_ms: r.endMs,
              last_heartbeat_ms: r.endMs,
              ui_wait_ms: 0,
              active_ms: activeMs,
              updated_at_ms: r.endMs,
            });
            for (const s of slices) {
              const existingSlice = db.db
                .prepare(
                  `SELECT active_ms, ui_wait_ms FROM agent_run_daily_slices
                   WHERE run_id = ? AND local_date = ?`,
                )
                .get(runId, s.localDate) as { active_ms: number; ui_wait_ms: number } | undefined;
              const sliceChanged =
                !existingSlice || existingSlice.active_ms !== s.activeMs || existingSlice.ui_wait_ms !== s.uiWaitMs;
              if (!sliceChanged) continue;
              db.db
                .prepare(
                  `INSERT OR REPLACE INTO agent_run_daily_slices (
                     run_id, local_date, machine_id, session_id, active_ms, ui_wait_ms, updated_at_ms
                   ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(runId, s.localDate, options.machineId, sessionId, s.activeMs, s.uiWaitMs, r.endMs);
              db.markDirty("day", s.localDate, r.endMs);
              db.markDirty("session", sessionId, r.endMs);
              stats.slicesInserted += 1;
            }
          }

          if (isSubagent && candidate.parentSessionId && llmCallsToInsert.length > 0) {
            db.markParentSubagentUsageDeduped(candidate.parentSessionId);
          }

          db.db.exec("COMMIT");
        } catch (err) {
          db.db.exec("ROLLBACK");
          throw err;
        }
      } else {
        for (const r of runs) {
          stats.slicesInserted += splitRunAcrossMidnights(r.startMs, r.endMs).length;
        }
      }

      if (isRefresh) {
        if (db && beforeCounts) {
          const afterCounts = {
            prompts: countSessionRows(db, "prompts", sessionId),
            llmCalls: countSessionRows(db, "llm_calls", sessionId),
            toolCalls: countSessionRows(db, "tool_calls", sessionId),
            events: countSessionRows(db, "telemetry_events", sessionId),
            runs: countSessionRows(db, "agent_runs", sessionId),
          };
          const deltas = {
            prompts: afterCounts.prompts - beforeCounts.prompts,
            llmCalls: afterCounts.llmCalls - beforeCounts.llmCalls,
            toolCalls: afterCounts.toolCalls - beforeCounts.toolCalls,
            events: afterCounts.events - beforeCounts.events,
            runs: afterCounts.runs - beforeCounts.runs,
          };
          if (deltas.prompts + deltas.llmCalls + deltas.toolCalls + deltas.events + deltas.runs > 0) {
            stats.refreshedSessions += 1;
          }
          stats.promptsInserted += deltas.prompts;
          stats.llmCallsInserted += deltas.llmCalls;
          stats.toolCallsInserted += deltas.toolCalls;
          stats.eventsInserted += deltas.events;
          stats.agentRunsInserted += deltas.runs;
        }
      } else {
        stats.importedSessions += 1;
        stats.promptsInserted += promptsToInsert.length;
        stats.llmCallsInserted += llmCallsToInsert.length;
        stats.toolCallsInserted += toolCallsToInsert.length;
        stats.agentRunsInserted += runs.length;
        stats.eventsInserted += eventsToInsert.length;
      }
    }
  } finally {
    db?.close();
  }

  return stats;
}

function parseCliArgs(argv: string[]): BackfillOptions {
  const cfg = loadConfig();
  const agentDir = resolveAgentDir();
  let dbPath = cfg.dbPath;
  let machineId = cfg.machineId;
  let sessionsDir = join(agentDir, "sessions");
  let archiveDir: string | null = join(agentDir, "session-archive");
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--no-archive") archiveDir = null;
    else if (arg === "--db" && argv[i + 1]) dbPath = resolve(argv[++i]);
    else if (arg === "--machine-id" && argv[i + 1]) machineId = argv[++i];
    else if (arg === "--sessions-dir" && argv[i + 1]) sessionsDir = resolve(argv[++i]);
    else if (arg === "--archive-dir" && argv[i + 1]) archiveDir = resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }

  return { dbPath, machineId, sessionsDir, archiveDir, dryRun };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const stats = await backfillSessions(opts);
  console.log(JSON.stringify({ dryRun: Boolean(opts.dryRun), dbPath: opts.dbPath, ...stats }, null, 2));
}
