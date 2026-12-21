import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { TelemetryConfig } from "../../core/src/config.ts";
import type { TelemetryDb } from "../../core/src/db.ts";
import { readJsonlFile } from "../../core/src/jsonl.ts";
import { normalizeModelInfo } from "../../core/src/model.ts";
import { loadPricingCatalog, type PricingCatalog } from "../../core/src/pricing.ts";
import { resolveProject, type ResolvedProject } from "../../core/src/project.ts";
import { splitRunAcrossMidnights, toLocalDate, type PauseInterval } from "../../core/src/time.ts";

export interface ClaudeTranscriptStats {
  sessionsImported: number;
  subagentsImported: number;
  promptsInserted: number;
  llmCallsInserted: number;
  toolCallsInserted: number;
  agentRunsInserted: number;
  skippedUnchanged: number;
  badLines: number;
  errors: string[];
}

export interface ClaudeHookResult {
  shouldBackgroundSync: boolean;
}

interface ClaudeRunState {
  runId: string;
  sessionId: string;
  startedAtMs: number;
  lastHeartbeatMs: number;
  pauses: PauseInterval[];
  openPauseStartMs: number | null;
}

interface ClaudeToolState {
  toolName: string;
  startedAtMs: number;
}

interface ClaudeTranscriptCursor {
  size: number;
  mtimeMs: number;
}

interface DedupedAssistantCall {
  requestKey: string;
  hasRealRequestId: boolean;
  timestampMs: number;
  model: string;
  provider: string;
  thinkingLevel: string | null;
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

interface ToolUseMeta {
  toolName: string;
  startedAtMs: number | null;
}

interface ToolResultMeta {
  toolUseId: string;
  timestampMs: number;
  isError: boolean;
}

interface RunEvent {
  role: "user" | "assistant" | "tool";
  startMs: number;
  endMs: number;
}

const SUBAGENT_FILENAME_RE = /^agent-([^/]+)\.jsonl$/;
const MAX_RUN_GAP_MS = 15 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseTs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(raw);
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return Math.round(parsed);
  }
  return fallbackMs;
}

function countClaudeUserContent(content: unknown): {
  isToolResult: boolean;
  charCount: number;
  imageCount: number;
} {
  if (typeof content === "string") {
    return { isToolResult: false, charCount: content.length, imageCount: 0 };
  }
  if (!Array.isArray(content)) {
    return { isToolResult: false, charCount: 0, imageCount: 0 };
  }
  let hasToolResult = false;
  let charCount = 0;
  let imageCount = 0;
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "tool_result") {
      hasToolResult = true;
    } else if (part.type === "text" && typeof part.text === "string") {
      charCount += part.text.length;
    } else if (part.type === "image") {
      imageCount += 1;
    }
  }
  return { isToolResult: hasToolResult, charCount, imageCount };
}

function reconstructRuns(events: RunEvent[]): Array<{ startMs: number; endMs: number }> {
  const runs: Array<{ startMs: number; endMs: number }> = [];
  let curStart: number | null = null;
  let curEnd: number | null = null;

  const flush = () => {
    if (curStart !== null && curEnd !== null) {
      runs.push({ startMs: curStart, endMs: Math.max(curStart, curEnd) });
    }
    curStart = null;
    curEnd = null;
  };

  for (const ev of events) {
    if (ev.role === "user" || (curEnd !== null && ev.startMs - curEnd > MAX_RUN_GAP_MS)) {
      flush();
      curStart = ev.startMs;
      curEnd = ev.endMs;
      continue;
    }
    if (curStart === null) curStart = ev.startMs;
    curEnd = Math.max(curEnd ?? ev.endMs, ev.endMs);
  }
  flush();
  return runs;
}

function buildTurnDurationRuns(
  turnDurations: Array<{ id: string; endMs: number; durationMs: number }>,
  runEvents: RunEvent[],
  ccSessionId: string,
  safeStart: number,
): Array<{ id: string; startMs: number; endMs: number }> {
  const sorted = turnDurations
    .map((t) => ({
      id: t.id,
      startMs: Math.max(safeStart, t.endMs - t.durationMs),
      endMs: Math.max(safeStart, t.endMs),
    }))
    .sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs);

  const merged: Array<{ id: string; startMs: number; endMs: number }> = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last && item.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, item.endMs);
    } else {
      merged.push(item);
    }
  }

  const eventTs: number[] = [];
  for (const ev of runEvents) {
    if (ev.startMs > 0) eventTs.push(ev.startMs);
    if (ev.endMs > 0 && ev.endMs !== ev.startMs) eventTs.push(ev.endMs);
  }
  eventTs.sort((a, b) => a - b);

  const out: Array<{ id: string; startMs: number; endMs: number }> = [];
  for (const ivl of merged) {
    if (ivl.endMs - ivl.startMs <= MAX_RUN_GAP_MS) {
      out.push({ id: `cc:run:${ccSessionId}:${ivl.id}`, startMs: ivl.startMs, endMs: ivl.endMs });
      continue;
    }

    const inside = eventTs.filter((ts) => ts > ivl.startMs && ts < ivl.endMs);
    if (inside.length === 0) {
      out.push({ id: `cc:run:${ccSessionId}:${ivl.id}`, startMs: ivl.startMs, endMs: ivl.endMs });
      continue;
    }

    const pts = [ivl.startMs, ...inside, ivl.endMs];
    const segs: Array<{ startMs: number; endMs: number }> = [];
    let segStart = pts[0];
    let segEnd = pts[0];
    for (let i = 1; i < pts.length; i++) {
      if (pts[i] - segEnd > MAX_RUN_GAP_MS) {
        if (segEnd > segStart) {
          segs.push({ startMs: segStart, endMs: segEnd });
        }
        segStart = pts[i];
        segEnd = pts[i];
      } else {
        segEnd = pts[i];
      }
    }
    if (segEnd > segStart) {
      segs.push({ startMs: segStart, endMs: segEnd });
    }

    if (segs.length === 0) {
      out.push({ id: `cc:run:${ccSessionId}:${ivl.id}`, startMs: ivl.startMs, endMs: ivl.endMs });
    } else if (segs.length === 1) {
      out.push({ id: `cc:run:${ccSessionId}:${ivl.id}`, startMs: segs[0].startMs, endMs: segs[0].endMs });
    } else {
      for (let idx = 0; idx < segs.length; idx++) {
        out.push({
          id: `cc:run:${ccSessionId}:${ivl.id}:${idx}`,
          startMs: segs[idx].startMs,
          endMs: segs[idx].endMs,
        });
      }
    }
  }
  return out;
}

async function readEarliestTimestampMs(filePath: string): Promise<number> {
  let found = 0;
  let count = 0;
  await readJsonlFile(filePath, (line) => {
    count += 1;
    try {
      const obj = JSON.parse(line) as unknown;
      if (isRecord(obj)) {
        const ts = parseTs(obj.timestamp, 0);
        if (ts > 0) found = ts;
      }
    } catch {}
    if (found > 0 || count >= 20) return false;
  });
  if (found > 0) return found;
  try {
    return Math.round(statSync(filePath).mtimeMs);
  } catch {
    return 0;
  }
}

function extractSubagentInfo(filePath: string): { isSubagent: boolean; agentId: string | null; parentSessionId: string | null } {
  const parentDir = dirname(filePath);
  if (basename(parentDir) === "subagents") {
    const fileMatch = basename(filePath).match(SUBAGENT_FILENAME_RE);
    const grandParent = dirname(parentDir);
    const parentRawId = basename(grandParent);
    return {
      isSubagent: true,
      agentId: fileMatch ? fileMatch[1] : null,
      parentSessionId: parentRawId || null,
    };
  }
  return { isSubagent: false, agentId: null, parentSessionId: null };
}

function makeEmptyStats(): ClaudeTranscriptStats {
  return {
    sessionsImported: 0,
    subagentsImported: 0,
    promptsInserted: 0,
    llmCallsInserted: 0,
    toolCallsInserted: 0,
    agentRunsInserted: 0,
    skippedUnchanged: 0,
    badLines: 0,
    errors: [],
  };
}

function mergeStats(target: ClaudeTranscriptStats, src: ClaudeTranscriptStats): void {
  target.sessionsImported += src.sessionsImported;
  target.subagentsImported += src.subagentsImported;
  target.promptsInserted += src.promptsInserted;
  target.llmCallsInserted += src.llmCallsInserted;
  target.toolCallsInserted += src.toolCallsInserted;
  target.agentRunsInserted += src.agentRunsInserted;
  target.skippedUnchanged += src.skippedUnchanged;
  target.badLines += src.badLines;
  target.errors.push(...src.errors);
}

export async function syncClaudeTranscript(
  db: TelemetryDb | null,
  cfg: TelemetryConfig,
  transcriptPath: string,
  opts: {
    sessionIdOverride?: string;
    parentSessionIdOverride?: string | null;
    agentIdOverride?: string | null;
    force?: boolean;
    dryRun?: boolean;
    includeSubagents?: boolean;
    projectCache?: Map<string, ResolvedProject>;
    pricing?: PricingCatalog;
  } = {},
): Promise<ClaudeTranscriptStats> {
  const stats = makeEmptyStats();
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return stats;
  }

  let fileStat: ClaudeTranscriptCursor;
  try {
    const st = statSync(transcriptPath);
    fileStat = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch (err) {
    stats.errors.push(`stat ${transcriptPath}: ${err instanceof Error ? err.message : String(err)}`);
    return stats;
  }

  const subMeta = extractSubagentInfo(transcriptPath);
  const pathRawId = basename(transcriptPath, ".jsonl");
  const isSubagent = subMeta.isSubagent || Boolean(opts.agentIdOverride);
  let rawSessionId = opts.sessionIdOverride || (isSubagent ? subMeta.parentSessionId || "" : pathRawId);
  let agentId = opts.agentIdOverride || subMeta.agentId || null;

  const cursorKey = `cc:tx:${resolve(transcriptPath)}`;
  const prevCursor = db?.getImporterCursor<ClaudeTranscriptCursor>(cursorKey) ?? null;

  if (
    !opts.force &&
    !opts.dryRun &&
    prevCursor &&
    prevCursor.size === fileStat.size &&
    prevCursor.mtimeMs === fileStat.mtimeMs
  ) {
    stats.skippedUnchanged += 1;
    if (opts.includeSubagents && !isSubagent) {
      await syncSiblingSubagents(db, cfg, transcriptPath, rawSessionId, opts, stats);
    }
    return stats;
  }

  let cwd = "";
  let gitBranch: string | null = null;
  let sessionName: string | null = null;
  let provider = "anthropic";
  let mode = "cli";
  let startedAtMs = 0;
  let endedAtMs = 0;

  const prompts: Array<{ id: string; hasRealUuid: boolean; charCount: number; imageCount: number; ts: number }> = [];
  const assistantByRequest = new Map<string, DedupedAssistantCall>();
  const toolUses = new Map<string, ToolUseMeta>();
  const callStartedMs = new Map<string, number>();
  const toolResults: ToolResultMeta[] = [];
  const turnDurations: Array<{ id: string; endMs: number; durationMs: number }> = [];
  const runEvents: RunEvent[] = [];

  await readJsonlFile(transcriptPath, (line) => {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      stats.badLines += 1;
      return;
    }
    if (!isRecord(obj)) return;

    if (!rawSessionId && typeof obj.sessionId === "string" && obj.sessionId) {
      rawSessionId = obj.sessionId;
    }
    if (isSubagent && !agentId && typeof obj.agentId === "string" && obj.agentId) {
      agentId = obj.agentId;
    }
    if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) {
      cwd = obj.cwd.trim();
    }
    if (!gitBranch && typeof obj.gitBranch === "string" && obj.gitBranch.trim()) {
      gitBranch = obj.gitBranch.trim();
    }
    if (typeof obj.entrypoint === "string" && obj.entrypoint.trim()) {
      mode = obj.entrypoint.trim();
    }

    const type = obj.type;
    const ts = parseTs(obj.timestamp, endedAtMs || startedAtMs);
    if (ts > 0) {
      if (startedAtMs === 0 || ts < startedAtMs) startedAtMs = ts;
      if (ts > endedAtMs) endedAtMs = ts;
    }

    if (type === "ai-title" && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
      sessionName = obj.aiTitle.trim();
      return;
    }

    if (type === "api-request-route" && typeof obj.provider === "string" && obj.provider.trim()) {
      provider = obj.provider.trim();
      return;
    }

    if (type === "call-started" && typeof obj.toolUseId === "string" && obj.toolUseId) {
      if (ts > 0) callStartedMs.set(obj.toolUseId, ts);
      if (typeof obj.name === "string" && obj.name) {
        toolUses.set(obj.toolUseId, {
          toolName: obj.name,
          startedAtMs: ts > 0 ? ts : null,
        });
      }
      return;
    }

    if (type === "system" && obj.subtype === "turn_duration") {
      const dur = typeof obj.durationMs === "number" && Number.isFinite(obj.durationMs) ? Math.max(0, Math.round(obj.durationMs)) : null;
      if (dur !== null && ts > 0) {
        turnDurations.push({
          id: typeof obj.uuid === "string" && obj.uuid ? obj.uuid : String(ts),
          endMs: ts,
          durationMs: dur,
        });
      }
      return;
    }

    if (type === "user" && isRecord(obj.message)) {
      const info = countClaudeUserContent(obj.message.content);
      if (info.isToolResult && Array.isArray(obj.message.content)) {
        for (const part of obj.message.content) {
          if (isRecord(part) && part.type === "tool_result" && typeof part.tool_use_id === "string") {
            toolResults.push({
              toolUseId: part.tool_use_id,
              timestampMs: ts || Date.now(),
              isError: Boolean(part.is_error),
            });
          }
        }
        if (ts > 0) runEvents.push({ role: "tool", startMs: ts, endMs: ts });
        return;
      }
      if (!obj.isMeta) {
        const trimmedUuid = typeof obj.uuid === "string" ? obj.uuid.trim() : "";
        const hasRealUuid = trimmedUuid.length > 0;
        const promptId = hasRealUuid ? trimmedUuid : `${ts}:${prompts.length}`;
        prompts.push({
          id: promptId,
          hasRealUuid,
          charCount: info.charCount,
          imageCount: info.imageCount,
          ts: ts || Date.now(),
        });
        if (ts > 0) runEvents.push({ role: "user", startMs: ts, endMs: ts });
      }
      return;
    }

    if (type === "assistant" && isRecord(obj.message)) {
      const msg = obj.message;
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (isRecord(part) && part.type === "tool_use" && typeof part.id === "string") {
            toolUses.set(part.id, {
              toolName: typeof part.name === "string" && part.name ? part.name : "unknown",
              startedAtMs: callStartedMs.get(part.id) ?? (ts > 0 ? ts : null),
            });
          }
        }
      }

      if (typeof msg.model !== "string" || !isRecord(msg.usage)) return;
      const normalized = normalizeModelInfo(
        msg.model,
        provider,
        typeof obj.perTurnEffort === "string"
          ? obj.perTurnEffort
          : typeof obj.effort === "string"
            ? obj.effort
            : null,
      );
      if (!normalized) return;

      const u = msg.usage;
      const inputTokens = Math.max(0, Math.round(typeof u.input_tokens === "number" ? u.input_tokens : 0));
      // Anthropic/Claude output_tokens already includes thinking_tokens.
      const outputTokens = Math.max(0, Math.round(typeof u.output_tokens === "number" ? u.output_tokens : 0));
      const cacheReadTokens = Math.max(
        0,
        Math.round(typeof u.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : 0),
      );
      const cacheWriteTokens = Math.max(
        0,
        Math.round(typeof u.cache_creation_input_tokens === "number" ? u.cache_creation_input_tokens : 0),
      );
      const cacheCreation = isRecord(u.cache_creation) ? u.cache_creation : null;
      const cacheWrite1hTokens =
        cacheCreation && typeof cacheCreation.ephemeral_1h_input_tokens === "number"
          ? Math.max(0, Math.round(cacheCreation.ephemeral_1h_input_tokens))
          : 0;
      const outDetails = isRecord(u.output_tokens_details) ? u.output_tokens_details : null;
      const reasoningTokens = Math.max(
        0,
        Math.round(outDetails && typeof outDetails.thinking_tokens === "number" ? outDetails.thinking_tokens : 0),
      );
      const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

      const trimmedRequestId = typeof obj.requestId === "string" ? obj.requestId.trim() : "";
      const hasRealRequestId = trimmedRequestId.length > 0;
      const requestKey =
        trimmedRequestId ||
        (typeof msg.id === "string" && msg.id) ||
        (typeof obj.uuid === "string" && obj.uuid) ||
        String(ts);

      // Keep the LAST record per requestKey (streaming emits multiple blocks per API request).
      assistantByRequest.set(requestKey, {
        requestKey,
        hasRealRequestId,
        timestampMs: ts || Date.now(),
        model: normalized.modelId,
        provider: normalized.provider,
        thinkingLevel: normalized.thinkingLevel,
        stopReason: typeof msg.stop_reason === "string" ? msg.stop_reason : null,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        cacheWrite1hTokens,
        reasoningTokens,
        totalTokens,
      });

      if (ts > 0) runEvents.push({ role: "assistant", startMs: ts, endMs: ts });
    }
  });

  if (!rawSessionId) {
    return stats;
  }

  const parentCcId = isSubagent
    ? opts.parentSessionIdOverride !== undefined
      ? opts.parentSessionIdOverride
      : subMeta.parentSessionId
        ? `cc:${subMeta.parentSessionId}`
        : `cc:${rawSessionId}`
    : null;
  const ccSessionId = isSubagent ? `${parentCcId}:sub:${agentId || pathRawId}` : `cc:${rawSessionId}`;

  const projectPath = cwd || process.cwd();
  let project = opts.projectCache?.get(projectPath);
  if (!project) {
    project = resolveProject(projectPath, cfg.machineId);
    opts.projectCache?.set(projectPath, project);
  }

  const safeStart = startedAtMs || fileStat.mtimeMs || Date.now();
  const safeEnd = Math.max(safeStart, endedAtMs || safeStart);

  const syntheticRuns =
    turnDurations.length > 0
      ? buildTurnDurationRuns(turnDurations, runEvents, ccSessionId, safeStart)
      : reconstructRuns(runEvents).map((r, i) => ({
          id: `cc:run:${ccSessionId}:${i}`,
          startMs: r.startMs,
          endMs: r.endMs,
        }));

  if (opts.dryRun || !db) {
    stats.sessionsImported += isSubagent ? 0 : 1;
    stats.subagentsImported += isSubagent ? 1 : 0;
    stats.promptsInserted += prompts.length;
    stats.llmCallsInserted += assistantByRequest.size;
    stats.toolCallsInserted += toolResults.length;
    stats.agentRunsInserted += syntheticRuns.length;
    if (opts.includeSubagents && !isSubagent) {
      await syncSiblingSubagents(db, cfg, transcriptPath, rawSessionId, opts, stats);
    }
    return stats;
  }

  const shouldReplaceSyntheticRuns = Boolean(opts.force) && !db.hasLiveAgentRuns(ccSessionId, "cc:run:");
  const shouldInsertRuns = shouldReplaceSyntheticRuns || !db.hasSessionAgentRuns(ccSessionId);
  const pricing = opts.pricing ?? loadPricingCatalog(cfg);

  db.db.exec("BEGIN IMMEDIATE");
  try {
    const dirtyDates = new Set<string>();
    const replaceDates = new Set<string>();

    if (opts.force) {
      for (const row of db.db
        .prepare("DELETE FROM prompts WHERE session_id = ? RETURNING local_date")
        .all(ccSessionId) as Array<{ local_date: string }>) {
        replaceDates.add(row.local_date);
      }
      for (const row of db.db
        .prepare("DELETE FROM llm_calls WHERE session_id = ? RETURNING local_date")
        .all(ccSessionId) as Array<{ local_date: string }>) {
        replaceDates.add(row.local_date);
      }
      // Prune legacy session-scoped tool_calls IDs (`cc:cc:...`) replaced by `cc:tool:...`.
      for (const row of db.db
        .prepare("DELETE FROM tool_calls WHERE session_id = ? AND id LIKE 'cc:cc:%' RETURNING local_date")
        .all(ccSessionId) as Array<{ local_date: string }>) {
        replaceDates.add(row.local_date);
      }
    }

    db.upsertProject({
      id: project.id,
      machine_id: cfg.machineId,
      name: project.name,
      root_path: project.rootPath,
      repo_remote: project.repoRemote,
      created_at_ms: safeStart,
      updated_at_ms: safeEnd,
    });

    db.upsertSession({
      id: ccSessionId,
      machine_id: cfg.machineId,
      project_id: project.id,
      agent: "claude-code",
      mode,
      git_branch: gitBranch ?? project.gitBranch,
      session_name: sessionName,
      is_subagent: isSubagent ? 1 : 0,
      parent_session_id: parentCcId,
      is_ephemeral: 0,
      started_at_ms: safeStart,
      ended_at_ms: safeEnd,
      updated_at_ms: safeEnd,
    });

    for (const p of prompts) {
      const localDate = toLocalDate(p.ts);
      const promptRowId = p.hasRealUuid ? `cc:prompt:uuid:${p.id}` : `cc:prompt:${ccSessionId}:${p.id}`;
      const info = db.db
        .prepare(
          `INSERT OR IGNORE INTO prompts (
             id, machine_id, session_id, local_date, source, delivery_mode,
             char_count, image_count, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          promptRowId,
          cfg.machineId,
          ccSessionId,
          localDate,
          "claude-code",
          "normal",
          p.charCount,
          p.imageCount,
          p.ts,
        );
      if (info.changes > 0) {
        stats.promptsInserted += 1;
        dirtyDates.add(localDate);
      }
    }

    for (const c of assistantByRequest.values()) {
      const est = pricing.estimate(
        c.provider,
        c.model,
        {
          inputTokens: c.inputTokens,
          outputTokens: c.outputTokens,
          cacheReadTokens: c.cacheReadTokens,
          cacheWriteTokens: c.cacheWriteTokens,
          cacheWrite1hTokens: c.cacheWrite1hTokens,
        },
        { createdAtMs: c.timestampMs },
      );
      const llmRowId = c.hasRealRequestId
        ? `cc:llm:req:${c.requestKey}`
        : `cc:llm:${ccSessionId}:${c.requestKey}`;
      const localDate = toLocalDate(c.timestampMs);
      const info = db.db
        .prepare(
          `INSERT OR IGNORE INTO llm_calls (
             id, machine_id, session_id, local_date, source, provider, model_id,
             selected_model, thinking_level, stop_reason,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             reasoning_tokens, total_tokens,
             cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total,
             cost_from_provider, duration_ms, deduped, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          llmRowId,
          cfg.machineId,
          ccSessionId,
          localDate,
          "assistant",
          c.provider,
          c.model,
          c.model,
          c.thinkingLevel,
          c.stopReason,
          c.inputTokens,
          c.outputTokens,
          c.cacheReadTokens,
          c.cacheWriteTokens,
          c.reasoningTokens,
          c.totalTokens,
          est?.costInput ?? 0,
          est?.costOutput ?? 0,
          est?.costCacheRead ?? 0,
          est?.costCacheWrite ?? 0,
          est?.costTotal ?? 0,
          0,
          null,
          0,
          c.timestampMs,
        );
      if (info.changes > 0) {
        stats.llmCallsInserted += 1;
        dirtyDates.add(localDate);
      }
    }

    for (const tr of toolResults) {
      const meta = toolUses.get(tr.toolUseId);
      const started = meta?.startedAtMs ?? callStartedMs.get(tr.toolUseId) ?? null;
      const durationMs =
        started !== null && tr.timestampMs >= started ? Math.max(0, tr.timestampMs - started) : null;
      const localDate = toLocalDate(tr.timestampMs);
      const info = db.db
        .prepare(
          `INSERT OR IGNORE INTO tool_calls (
             id, machine_id, session_id, local_date, tool_call_id,
             parent_tool_call_id, tool_name, duration_ms, is_error, blocked, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `cc:tool:${tr.toolUseId}`,
          cfg.machineId,
          ccSessionId,
          localDate,
          tr.toolUseId,
          null,
          meta?.toolName ?? "unknown",
          durationMs,
          tr.isError ? 1 : 0,
          0,
          tr.timestampMs,
        );
      if (info.changes > 0) {
        stats.toolCallsInserted += 1;
        dirtyDates.add(localDate);
      }
    }

    if (shouldReplaceSyntheticRuns) {
      const oldSliceDates = db.db
        .prepare(
          `SELECT DISTINCT local_date
           FROM agent_run_daily_slices
           WHERE session_id = ? AND run_id LIKE 'cc:run:%'`,
        )
        .all(ccSessionId) as Array<{ local_date: string }>;
      for (const row of oldSliceDates) {
        replaceDates.add(row.local_date);
      }
      db.db
        .prepare("DELETE FROM agent_run_daily_slices WHERE session_id = ? AND run_id LIKE 'cc:run:%'")
        .run(ccSessionId);
      db.db
        .prepare("DELETE FROM agent_runs WHERE session_id = ? AND id LIKE 'cc:run:%'")
        .run(ccSessionId);
    }

    if (shouldInsertRuns) {
      for (const r of syntheticRuns) {
        const slices = splitRunAcrossMidnights(r.startMs, r.endMs);
        const activeMs = slices.reduce((sum, s) => sum + s.activeMs, 0);
        db.upsertAgentRun({
          id: r.id,
          machine_id: cfg.machineId,
          session_id: ccSessionId,
          pid: null,
          status: "completed",
          started_at_ms: r.startMs,
          ended_at_ms: r.endMs,
          last_heartbeat_ms: r.endMs,
          ui_wait_ms: 0,
          active_ms: activeMs,
          updated_at_ms: r.endMs,
        });
        for (const s of slices) {
          db.db
            .prepare(
              `INSERT OR REPLACE INTO agent_run_daily_slices (
                 run_id, local_date, machine_id, session_id, active_ms, ui_wait_ms, updated_at_ms
               ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(r.id, s.localDate, cfg.machineId, ccSessionId, s.activeMs, s.uiWaitMs, r.endMs);
          dirtyDates.add(s.localDate);
        }
        stats.agentRunsInserted += 1;
      }
    }

    const nowMs = Date.now();
    for (const d of replaceDates) {
      db.markDirty("day", d, nowMs, true);
    }
    for (const d of dirtyDates) {
      if (!replaceDates.has(d)) {
        db.markDirty("day", d, nowMs, false);
      }
    }
    if (dirtyDates.size > 0 || replaceDates.size > 0) {
      db.markDirty("session", ccSessionId, nowMs);
    }

    db.setImporterCursor(cursorKey, fileStat, nowMs);

    db.db.exec("COMMIT");
  } catch (err) {
    db.db.exec("ROLLBACK");
    throw err;
  }

  stats.sessionsImported += isSubagent ? 0 : 1;
  stats.subagentsImported += isSubagent ? 1 : 0;

  if (opts.includeSubagents && !isSubagent) {
    await syncSiblingSubagents(
      db,
      cfg,
      transcriptPath,
      rawSessionId,
      { ...opts, pricing },
      stats,
    );
  }

  return stats;
}

async function syncSiblingSubagents(
  db: TelemetryDb | null,
  cfg: TelemetryConfig,
  mainTranscriptPath: string,
  parentRawSessionId: string,
  opts: {
    force?: boolean;
    dryRun?: boolean;
    projectCache?: Map<string, ResolvedProject>;
    pricing?: PricingCatalog;
  },
  stats: ClaudeTranscriptStats,
): Promise<void> {
  const base = basename(mainTranscriptPath, ".jsonl");
  const subDir = join(dirname(mainTranscriptPath), base, "subagents");
  if (!existsSync(subDir)) return;
  const entries = readdirSync(subDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const subPath = join(subDir, entry.name);
    const match = entry.name.match(SUBAGENT_FILENAME_RE);
    const subStats = await syncClaudeTranscript(db, cfg, subPath, {
      sessionIdOverride: parentRawSessionId,
      parentSessionIdOverride: `cc:${parentRawSessionId}`,
      agentIdOverride: match ? match[1] : basename(entry.name, ".jsonl"),
      force: opts.force,
      dryRun: opts.dryRun,
      includeSubagents: false,
      projectCache: opts.projectCache,
      pricing: opts.pricing,
    });
    mergeStats(stats, subStats);
  }
}

function closeOpenPause(run: ClaudeRunState, nowMs: number): void {
  if (run.openPauseStartMs !== null) {
    run.pauses.push({ startMs: run.openPauseStartMs, endMs: Math.max(run.openPauseStartMs, nowMs) });
    run.openPauseStartMs = null;
  }
}

function pulseRun(db: TelemetryDb, run: ClaudeRunState, nowMs: number): void {
  run.lastHeartbeatMs = Math.max(run.lastHeartbeatMs, nowMs);
  const pauses = [...run.pauses];
  if (run.openPauseStartMs !== null) {
    pauses.push({ startMs: run.openPauseStartMs, endMs: Math.max(run.openPauseStartMs, nowMs) });
  }
  const slices = splitRunAcrossMidnights(run.startedAtMs, nowMs, pauses);
  const activeMs = slices.reduce((sum, s) => sum + s.activeMs, 0);
  const uiWaitMs = slices.reduce((sum, s) => sum + s.uiWaitMs, 0);
  db.updateRunHeartbeat(run.runId, run.lastHeartbeatMs, uiWaitMs, activeMs, nowMs);
}

function ensureClaudeSession(
  db: TelemetryDb,
  cfg: TelemetryConfig,
  rawSessionId: string,
  cwd: string,
  nowMs: number,
  extra: { isSubagent?: boolean; parentSessionId?: string | null; mode?: string } = {},
): string {
  const project = resolveProject(cwd || process.cwd(), cfg.machineId);
  db.upsertProject({
    id: project.id,
    machine_id: cfg.machineId,
    name: project.name,
    root_path: project.rootPath,
    repo_remote: project.repoRemote,
    created_at_ms: nowMs,
    updated_at_ms: nowMs,
  });

  const sessionId = `cc:${rawSessionId}`;
  db.upsertSession({
    id: sessionId,
    machine_id: cfg.machineId,
    project_id: project.id,
    agent: "claude-code",
    mode: extra.mode ?? "cli",
    git_branch: project.gitBranch,
    session_name: null,
    is_subagent: extra.isSubagent ? 1 : 0,
    parent_session_id: extra.parentSessionId ?? null,
    is_ephemeral: 0,
    started_at_ms: nowMs,
    ended_at_ms: null,
    updated_at_ms: nowMs,
  });
  return sessionId;
}

export async function handleClaudeHook(
  eventName: string,
  payload: Record<string, unknown>,
  db: TelemetryDb,
  cfg: TelemetryConfig,
  nowMs = Date.now(),
): Promise<ClaudeHookResult> {
  const rawSessionId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
  if (!rawSessionId) return { shouldBackgroundSync: false };
  const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : process.cwd();
  const transcriptPath = typeof payload.transcript_path === "string" ? payload.transcript_path.trim() : "";
  const runKey = `cc:run:${rawSessionId}`;

  switch (eventName) {
    case "SessionStart": {
      db.recoverCrashedRuns(cfg.machineId, nowMs);
      ensureClaudeSession(db, cfg, rawSessionId, cwd, nowMs);
      return { shouldBackgroundSync: false };
    }

    case "UserPromptSubmit": {
      const sessionId = ensureClaudeSession(db, cfg, rawSessionId, cwd, nowMs);
      const existing = db.getHookState<ClaudeRunState>(runKey);
      if (existing) {
        closeOpenPause(existing, nowMs);
        const slices = splitRunAcrossMidnights(existing.startedAtMs, nowMs, existing.pauses);
        db.upsertAgentRun({
          id: existing.runId,
          machine_id: cfg.machineId,
          session_id: sessionId,
          pid: null,
          status: "interrupted",
          started_at_ms: existing.startedAtMs,
          ended_at_ms: nowMs,
          last_heartbeat_ms: Math.max(existing.lastHeartbeatMs, nowMs),
          ui_wait_ms: slices.reduce((sum, s) => sum + s.uiWaitMs, 0),
          active_ms: slices.reduce((sum, s) => sum + s.activeMs, 0),
          updated_at_ms: nowMs,
        });
        db.replaceRunDailySlices(existing.runId, cfg.machineId, sessionId, slices, nowMs);
      }

      const runState: ClaudeRunState = {
        runId: randomUUID(),
        sessionId,
        startedAtMs: nowMs,
        lastHeartbeatMs: nowMs,
        pauses: [],
        openPauseStartMs: null,
      };
      db.setHookState(runKey, runState, nowMs);
      db.upsertAgentRun({
        id: runState.runId,
        machine_id: cfg.machineId,
        session_id: sessionId,
        pid: null,
        status: "running",
        started_at_ms: nowMs,
        ended_at_ms: null,
        last_heartbeat_ms: nowMs,
        ui_wait_ms: 0,
        active_ms: 0,
        updated_at_ms: nowMs,
      });
      return { shouldBackgroundSync: false };
    }

    case "PermissionRequest": {
      const runState = db.getHookState<ClaudeRunState>(runKey);
      if (runState && runState.openPauseStartMs === null) {
        runState.openPauseStartMs = nowMs;
        db.setHookState(runKey, runState, nowMs);
      }
      return { shouldBackgroundSync: false };
    }

    case "PreToolUse": {
      ensureClaudeSession(db, cfg, rawSessionId, cwd, nowMs);
      const runState = db.getHookState<ClaudeRunState>(runKey);
      if (runState) {
        closeOpenPause(runState, nowMs);
        pulseRun(db, runState, nowMs);
        db.setHookState(runKey, runState, nowMs);
      }
      const toolUseId = typeof payload.tool_use_id === "string" ? payload.tool_use_id.trim() : "";
      const toolName = typeof payload.tool_name === "string" && payload.tool_name.trim() ? payload.tool_name.trim() : "unknown";
      if (toolUseId) {
        db.setHookState(`cc:tool:${rawSessionId}:${toolUseId}`, { toolName, startedAtMs: nowMs } satisfies ClaudeToolState, nowMs);
      }
      return { shouldBackgroundSync: false };
    }

    case "PostToolUse":
    case "PostToolUseFailure": {
      const sessionId = ensureClaudeSession(db, cfg, rawSessionId, cwd, nowMs);
      const runState = db.getHookState<ClaudeRunState>(runKey);
      if (runState) {
        closeOpenPause(runState, nowMs);
        pulseRun(db, runState, nowMs);
        db.setHookState(runKey, runState, nowMs);
      }
      const toolUseId = typeof payload.tool_use_id === "string" && payload.tool_use_id.trim()
        ? payload.tool_use_id.trim()
        : randomUUID();
      const toolKey = `cc:tool:${rawSessionId}:${toolUseId}`;
      const prevTool = db.getHookState<ClaudeToolState>(toolKey);
      if (prevTool) db.deleteHookState(toolKey);
      const toolName =
        (typeof payload.tool_name === "string" && payload.tool_name.trim()) || prevTool?.toolName || "unknown";
      const durationMs =
        prevTool && nowMs >= prevTool.startedAtMs ? Math.max(0, nowMs - prevTool.startedAtMs) : null;

      db.insertToolCall({
        id: `cc:tool:${toolUseId}`,
        machine_id: cfg.machineId,
        session_id: sessionId,
        local_date: toLocalDate(nowMs),
        tool_call_id: toolUseId,
        parent_tool_call_id: null,
        tool_name: toolName,
        duration_ms: durationMs,
        is_error: eventName === "PostToolUseFailure" ? 1 : 0,
        blocked: 0,
        created_at_ms: nowMs,
      });
      return { shouldBackgroundSync: false };
    }

    case "SubagentStart": {
      const parentId = ensureClaudeSession(db, cfg, rawSessionId, cwd, nowMs);
      const agentId = typeof payload.agent_id === "string" ? payload.agent_id.trim() : "";
      if (agentId) {
        ensureClaudeSession(db, cfg, `${rawSessionId}:sub:${agentId}`, cwd, nowMs, {
          isSubagent: true,
          parentSessionId: parentId,
          mode: typeof payload.agent_type === "string" && payload.agent_type ? payload.agent_type : "subagent",
        });
      }
      return { shouldBackgroundSync: false };
    }

    case "SubagentStop": {
      const subTx = typeof payload.agent_transcript_path === "string" ? payload.agent_transcript_path.trim() : "";
      const agentId = typeof payload.agent_id === "string" ? payload.agent_id.trim() : "";
      if (subTx && existsSync(subTx)) {
        await syncClaudeTranscript(db, cfg, subTx, {
          sessionIdOverride: rawSessionId,
          parentSessionIdOverride: `cc:${rawSessionId}`,
          agentIdOverride: agentId || null,
          includeSubagents: false,
        });
      }
      return { shouldBackgroundSync: true };
    }

    case "Stop":
    case "SessionEnd": {
      const sessionId = ensureClaudeSession(db, cfg, rawSessionId, cwd, nowMs);
      const runState = db.getHookState<ClaudeRunState>(runKey);
      if (runState) {
        closeOpenPause(runState, nowMs);
        const endMs = Math.max(runState.startedAtMs, nowMs);
        const slices = splitRunAcrossMidnights(runState.startedAtMs, endMs, runState.pauses);
        db.upsertAgentRun({
          id: runState.runId,
          machine_id: cfg.machineId,
          session_id: sessionId,
          pid: null,
          status: eventName === "SessionEnd" ? "completed" : "completed",
          started_at_ms: runState.startedAtMs,
          ended_at_ms: endMs,
          last_heartbeat_ms: Math.max(runState.lastHeartbeatMs, endMs),
          ui_wait_ms: slices.reduce((sum, s) => sum + s.uiWaitMs, 0),
          active_ms: slices.reduce((sum, s) => sum + s.activeMs, 0),
          updated_at_ms: endMs,
        });
        db.replaceRunDailySlices(runState.runId, cfg.machineId, sessionId, slices, endMs);
        db.deleteHookState(runKey);
      }

      if (transcriptPath && existsSync(transcriptPath)) {
        await syncClaudeTranscript(db, cfg, transcriptPath, {
          sessionIdOverride: rawSessionId,
          includeSubagents: true,
        });
      }

      if (eventName === "SessionEnd") {
        db.endSession(sessionId, nowMs);
      }
      return { shouldBackgroundSync: true };
    }

    default:
      return { shouldBackgroundSync: false };
  }
}

export async function importClaudeSessions(
  db: TelemetryDb | null,
  cfg: TelemetryConfig,
  opts: {
    projectsDir?: string;
    dryRun?: boolean;
    force?: boolean;
  } = {},
): Promise<ClaudeTranscriptStats> {
  const projectsDir = opts.projectsDir ?? join(homedir(), ".claude", "projects");
  const stats = makeEmptyStats();
  if (!existsSync(projectsDir)) return stats;

  const projectCache = new Map<string, ResolvedProject>();
  const pricing = loadPricingCatalog(cfg);
  const candidates: Array<{ txPath: string; firstTs: number }> = [];
  const projEntries = readdirSync(projectsDir, { withFileTypes: true });
  for (const projEntry of projEntries) {
    if (!projEntry.isDirectory()) continue;
    const projPath = join(projectsDir, projEntry.name);
    const items = readdirSync(projPath, { withFileTypes: true });
    for (const item of items) {
      if (!item.isFile() || !item.name.endsWith(".jsonl")) continue;
      const txPath = join(projPath, item.name);
      const firstTs = await readEarliestTimestampMs(txPath);
      candidates.push({ txPath, firstTs });
    }
  }
  candidates.sort((a, b) => a.firstTs - b.firstTs || a.txPath.localeCompare(b.txPath));

  for (const { txPath } of candidates) {
    try {
      const s = await syncClaudeTranscript(db, cfg, txPath, {
        dryRun: opts.dryRun,
        force: opts.force,
        includeSubagents: true,
        projectCache,
        pricing,
      });
      mergeStats(stats, s);
    } catch (err) {
      stats.errors.push(`${txPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return stats;
}
