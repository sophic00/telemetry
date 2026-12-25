import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TelemetryConfig } from "../../core/src/config.ts";
import type { TelemetryDb } from "../../core/src/db.ts";
import { readJsonlFile } from "../../core/src/jsonl.ts";
import { normalizeModelInfo } from "../../core/src/model.ts";
import { loadPricingCatalog, type PricingCatalog } from "../../core/src/pricing.ts";
import { normalizeWorkspacePath, resolveProject, type ResolvedProject } from "../../core/src/project.ts";
import { splitRunAcrossMidnights, toLocalDate } from "../../core/src/time.ts";

export interface AntigravityStats {
  sessionsImported: number;
  promptsInserted: number;
  llmCallsInserted: number;
  toolCallsInserted: number;
  agentRunsInserted: number;
  skippedUnchanged: number;
  badLines: number;
  errors: string[];
}

export interface AntigravityHookResult {
  stdout: Record<string, unknown>;
  shouldBackgroundSync: boolean;
}

interface AntigravitySummaryMeta {
  title: string | null;
  workspacePath: string | null;
  parentConversationId: string | null;
}

interface AntigravityRunState {
  runId: string;
  sessionId: string;
  startedAtMs: number;
  lastHeartbeatMs: number;
}

interface AntigravityToolState {
  toolName: string;
  startedAtMs: number;
}

interface FileCursor {
  size: number;
  mtimeMs: number;
}

interface RunEvent {
  role: "user" | "assistant" | "tool";
  ts: number;
}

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
    if (ev.role === "user") {
      flush();
      curStart = ev.ts;
      curEnd = ev.ts;
      continue;
    }
    if (curStart === null) curStart = ev.ts;
    curEnd = Math.max(curEnd ?? ev.ts, ev.ts);
  }
  flush();
  return runs;
}

function loadAntigravitySummaries(summariesDbPath: string): Map<string, AntigravitySummaryMeta> {
  const map = new Map<string, AntigravitySummaryMeta>();
  if (!existsSync(summariesDbPath)) return map;

  let ro: DatabaseSync | null = null;
  try {
    ro = new DatabaseSync(summariesDbPath, { readOnly: true });
    const rows = ro
      .prepare("SELECT conversation_id, title, workspace_uris, parent_conversation_id FROM conversation_summaries")
      .all() as Array<{
      conversation_id: string;
      title: string;
      workspace_uris: string;
      parent_conversation_id: string;
    }>;

    for (const r of rows) {
      let workspacePath: string | null = null;
      if (r.workspace_uris) {
        try {
          const parsed = JSON.parse(r.workspace_uris) as unknown;
          if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].trim()) {
            workspacePath = normalizeWorkspacePath(parsed[0]);
          }
        } catch {
          // Ignore malformed URI JSON.
        }
      }
      map.set(r.conversation_id, {
        title: r.title && r.title.trim() ? r.title.trim() : null,
        workspacePath,
        parentConversationId: r.parent_conversation_id && r.parent_conversation_id.trim()
          ? r.parent_conversation_id.trim()
          : null,
      });
    }

    const parentTable = ro
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'")
      .get();
    if (parentTable) {
      const parentRows = ro
        .prepare("SELECT conversation_id, parent_id FROM conversation_parents")
        .all() as Array<{ conversation_id: string; parent_id: string }>;
      for (const pr of parentRows) {
        const existing = map.get(pr.conversation_id) ?? {
          title: null,
          workspacePath: null,
          parentConversationId: null,
        };
        if (!existing.parentConversationId && pr.parent_id) {
          existing.parentConversationId = pr.parent_id;
        }
        map.set(pr.conversation_id, existing);
      }
    }
  } catch {
    // Gracefully skip locked or unavailable summaries DB.
  } finally {
    try {
      ro?.close();
    } catch {
      // Ignore close errors.
    }
  }
  return map;
}

function makeEmptyStats(): AntigravityStats {
  return {
    sessionsImported: 0,
    promptsInserted: 0,
    llmCallsInserted: 0,
    toolCallsInserted: 0,
    agentRunsInserted: 0,
    skippedUnchanged: 0,
    badLines: 0,
    errors: [],
  };
}

export async function syncAntigravityTranscript(
  db: TelemetryDb | null,
  cfg: TelemetryConfig,
  conversationId: string,
  transcriptPath: string,
  opts: {
    includeTranscriptTools: boolean;
    workspacePath?: string | null;
    title?: string | null;
    parentConversationId?: string | null;
    summariesDbPath?: string;
    force?: boolean;
    dryRun?: boolean;
    projectCache?: Map<string, ResolvedProject>;
    pricing?: PricingCatalog;
  },
): Promise<AntigravityStats> {
  const stats = makeEmptyStats();
  if (!conversationId || !transcriptPath || !existsSync(transcriptPath)) {
    return stats;
  }

  let fileStat: FileCursor;
  try {
    const st = statSync(transcriptPath);
    fileStat = { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch (err) {
    stats.errors.push(`stat ${transcriptPath}: ${err instanceof Error ? err.message : String(err)}`);
    return stats;
  }

  const cursorKey = `ag:tx:${conversationId}`;
  const prevCursor = db?.getImporterCursor<FileCursor>(cursorKey) ?? null;
  if (
    !opts.force &&
    !opts.dryRun &&
    prevCursor &&
    prevCursor.size === fileStat.size &&
    prevCursor.mtimeMs === fileStat.mtimeMs
  ) {
    stats.skippedUnchanged += 1;
    return stats;
  }

  const prompts: Array<{ stepIdx: number; source: string; charCount: number; ts: number }> = [];
  const llmCalls: Array<{
    stepIdx: number;
    provider: string;
    modelId: string;
    selectedModel: string;
    thinkingLevel: string | null;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
    ts: number;
  }> = [];
  const txTools: Array<{ stepIdx: number; toolIdx: number; toolName: string; ts: number }> = [];
  const runEvents: RunEvent[] = [];

  let startedAtMs = 0;
  let endedAtMs = 0;

  await readJsonlFile(transcriptPath, (line) => {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      stats.badLines += 1;
      return;
    }
    if (!isRecord(obj)) return;

    const ts = parseTs(obj.created_at, endedAtMs || startedAtMs);
    if (ts > 0) {
      if (startedAtMs === 0 || ts < startedAtMs) startedAtMs = ts;
      if (ts > endedAtMs) endedAtMs = ts;
    }
    const stepIdx = typeof obj.step_index === "number" && Number.isFinite(obj.step_index) ? Math.round(obj.step_index) : -1;

    if (obj.type === "USER_INPUT") {
      const content = typeof obj.content === "string" ? obj.content : "";
      prompts.push({
        stepIdx: stepIdx >= 0 ? stepIdx : prompts.length,
        source: typeof obj.source === "string" && obj.source ? obj.source : "USER_EXPLICIT",
        charCount: content.length,
        ts: ts || Date.now(),
      });
      if (ts > 0) runEvents.push({ role: "user", ts });
      return;
    }

    if (obj.type === "PLANNER_RESPONSE") {
      const inputTokens = Math.max(0, Math.round(typeof obj.input_tokens === "number" ? obj.input_tokens : 0));
      const outputTokens = Math.max(0, Math.round(typeof obj.output_tokens === "number" ? obj.output_tokens : 0));
      const cacheReadTokens = Math.max(
        0,
        Math.round(typeof obj.cache_read_tokens === "number" ? obj.cache_read_tokens : 0),
      );
      const totalTokens = inputTokens + outputTokens + cacheReadTokens;
      const isTerminal =
        obj.status === "DONE" ||
        ((obj.status === "CANCELED" || obj.status === "ERROR") && totalTokens > 0);
      if (!isTerminal) return;

      if (typeof obj.model === "string") {
        const norm = normalizeModelInfo(obj.model);
        if (norm) {
          llmCalls.push({
            stepIdx: stepIdx >= 0 ? stepIdx : llmCalls.length,
            provider: norm.provider,
            modelId: norm.modelId,
            selectedModel: norm.selectedModel,
            thinkingLevel: norm.thinkingLevel,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            totalTokens,
            ts: ts || Date.now(),
          });
        }
      }

      if (obj.status === "DONE" && opts.includeTranscriptTools && Array.isArray(obj.tool_calls)) {
        for (let idx = 0; idx < obj.tool_calls.length; idx++) {
          const tc = obj.tool_calls[idx];
          if (!isRecord(tc)) continue;
          const toolName = typeof tc.name === "string" && tc.name.trim() ? tc.name.trim() : "unknown";
          txTools.push({
            stepIdx: stepIdx >= 0 ? stepIdx : llmCalls.length,
            toolIdx: idx,
            toolName,
            ts: ts || Date.now(),
          });
        }
      }

      if (ts > 0) runEvents.push({ role: "assistant", ts });
      return;
    }

    if (obj.type === "GENERIC" && ts > 0) {
      runEvents.push({ role: "tool", ts });
    }
  });

  const agSessionId = `ag:${conversationId}`;
  const rawWorkspace = opts.workspacePath || process.cwd();
  let project = opts.projectCache?.get(rawWorkspace);
  if (!project) {
    project = resolveProject(rawWorkspace, cfg.machineId);
    opts.projectCache?.set(rawWorkspace, project);
  }

  const safeStart = startedAtMs || fileStat.mtimeMs || Date.now();
  const safeEnd = Math.max(safeStart, endedAtMs || safeStart);
  const parentSessionId = opts.parentConversationId ? `ag:${opts.parentConversationId}` : null;
  const syntheticRuns = reconstructRuns(runEvents);

  if (opts.dryRun || !db) {
    stats.sessionsImported += 1;
    stats.promptsInserted += prompts.length;
    stats.llmCallsInserted += llmCalls.length;
    stats.toolCallsInserted += opts.includeTranscriptTools ? txTools.length : 0;
    stats.agentRunsInserted += syntheticRuns.length;
    return stats;
  }

  const canInsertTxTools =
    opts.includeTranscriptTools && !db.hasNonPrefixToolCalls(agSessionId, "ag:txtool:");
  const shouldInsertRuns = !db.hasSessionAgentRuns(agSessionId);
  const pricing = opts.pricing ?? loadPricingCatalog(cfg);

  db.db.exec("BEGIN IMMEDIATE");
  try {
    const dirtyDates = new Set<string>();
    const replaceDates = new Set<string>();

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
      id: agSessionId,
      machine_id: cfg.machineId,
      project_id: project.id,
      agent: "antigravity",
      mode: "antigravity",
      git_branch: project.gitBranch,
      session_name: opts.title ?? null,
      is_subagent: parentSessionId ? 1 : 0,
      parent_session_id: parentSessionId,
      is_ephemeral: 0,
      started_at_ms: safeStart,
      ended_at_ms: safeEnd,
      updated_at_ms: safeEnd,
    });

    for (const p of prompts) {
      const localDate = toLocalDate(p.ts);
      const info = db.db
        .prepare(
          `INSERT OR IGNORE INTO prompts (
             id, machine_id, session_id, local_date, source, delivery_mode,
             char_count, image_count, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `ag:prompt:${conversationId}:${p.stepIdx}`,
          cfg.machineId,
          agSessionId,
          localDate,
          p.source,
          "normal",
          p.charCount,
          0,
          p.ts,
        );
      if (info.changes > 0) {
        stats.promptsInserted += 1;
        dirtyDates.add(localDate);
      }
    }

    for (const l of llmCalls) {
      const llmRowId = `ag:llm:${conversationId}:${l.stepIdx}`;
      if (
        l.totalTokens > 0 &&
        db.hasOtherSessionDuplicateLlmCall(
          "antigravity",
          agSessionId,
          l.ts,
          l.modelId,
          l.inputTokens,
          l.outputTokens,
          l.cacheReadTokens,
        )
      ) {
        if (opts.force) {
          for (const row of db.db
            .prepare("DELETE FROM llm_calls WHERE id = ? RETURNING local_date")
            .all(llmRowId) as Array<{ local_date: string }>) {
            replaceDates.add(row.local_date);
          }
        }
        continue;
      }
      const est = pricing.estimate(l.provider, l.modelId, {
        inputTokens: l.inputTokens,
        outputTokens: l.outputTokens,
        cacheReadTokens: l.cacheReadTokens,
        cacheWriteTokens: 0,
      });
      const localDate = toLocalDate(l.ts);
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
          agSessionId,
          localDate,
          "assistant",
          l.provider,
          l.modelId,
          l.selectedModel,
          l.thinkingLevel,
          null,
          l.inputTokens,
          l.outputTokens,
          l.cacheReadTokens,
          0,
          0,
          l.totalTokens,
          est?.costInput ?? 0,
          est?.costOutput ?? 0,
          est?.costCacheRead ?? 0,
          est?.costCacheWrite ?? 0,
          est?.costTotal ?? 0,
          0,
          null,
          0,
          l.ts,
        );
      if (info.changes > 0) {
        stats.llmCallsInserted += 1;
        dirtyDates.add(localDate);
      }
    }

    if (canInsertTxTools) {
      for (const tc of txTools) {
        const id = `ag:txtool:${conversationId}:${tc.stepIdx}:${tc.toolIdx}`;
        const localDate = toLocalDate(tc.ts);
        const info = db.db
          .prepare(
            `INSERT OR IGNORE INTO tool_calls (
               id, machine_id, session_id, local_date, tool_call_id,
               parent_tool_call_id, tool_name, duration_ms, is_error, blocked, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            cfg.machineId,
            agSessionId,
            localDate,
            `${tc.stepIdx}:${tc.toolIdx}`,
            null,
            tc.toolName,
            null,
            0,
            0,
            tc.ts,
          );
        if (info.changes > 0) {
          stats.toolCallsInserted += 1;
          dirtyDates.add(localDate);
        }
      }
    }

    if (shouldInsertRuns) {
      for (let i = 0; i < syntheticRuns.length; i++) {
        const r = syntheticRuns[i];
        const runId = `ag:run:${conversationId}:${i}`;
        const slices = splitRunAcrossMidnights(r.startMs, r.endMs);
        const activeMs = slices.reduce((sum, s) => sum + s.activeMs, 0);
        db.upsertAgentRun({
          id: runId,
          machine_id: cfg.machineId,
          session_id: agSessionId,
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
            .run(runId, s.localDate, cfg.machineId, agSessionId, s.activeMs, s.uiWaitMs, r.endMs);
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
      db.markDirty("session", agSessionId, nowMs);
    }

    db.setImporterCursor(cursorKey, fileStat, nowMs);
    db.db.exec("COMMIT");
  } catch (err) {
    db.db.exec("ROLLBACK");
    throw err;
  }

  stats.sessionsImported += 1;
  return stats;
}

function antigravityDataDirs(): string[] {
  return [
    join(homedir(), ".gemini", "antigravity-cli"),
    join(homedir(), ".gemini", "antigravity"),
  ];
}

function transcriptDataRoot(transcriptPath: string): string | null {
  const logsDir = dirname(resolve(transcriptPath));
  const systemDir = dirname(logsDir);
  const convDir = dirname(systemDir);
  const brainDir = dirname(convDir);
  if (
    basename(logsDir) !== "logs" ||
    basename(systemDir) !== ".system_generated" ||
    basename(brainDir) !== "brain"
  ) {
    return null;
  }
  return dirname(brainDir);
}

function resolveSummariesDbPath(payload: Record<string, unknown>, explicit?: string): string {
  if (explicit) return explicit;
  const transcriptPath = typeof payload.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
  if (transcriptPath) {
    const root = transcriptDataRoot(transcriptPath);
    if (root) return join(root, "conversation_summaries.db");
  }
  const dirs = antigravityDataDirs();
  for (const dir of dirs) {
    const candidate = join(dir, "conversation_summaries.db");
    if (existsSync(candidate)) return candidate;
  }
  const existing = dirs.find((dir) => existsSync(dir));
  return join(existing ?? dirs[0], "conversation_summaries.db");
}

function resolveAntigravityCwd(payload: Record<string, unknown>, meta?: AntigravitySummaryMeta): string {
  if (typeof payload.cwd === "string" && payload.cwd.trim()) {
    return normalizeWorkspacePath(payload.cwd);
  }
  if (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === "string" && payload.workspacePaths[0].trim()) {
    return normalizeWorkspacePath(payload.workspacePaths[0]);
  }
  if (meta?.workspacePath) {
    return meta.workspacePath;
  }
  return process.cwd();
}

function ensureAgSession(
  db: TelemetryDb,
  cfg: TelemetryConfig,
  conversationId: string,
  payload: Record<string, unknown>,
  nowMs: number,
  summariesDbPath: string,
): { sessionId: string; meta: AntigravitySummaryMeta | undefined; cwd: string } {
  const summaries = loadAntigravitySummaries(summariesDbPath);
  const meta = summaries.get(conversationId);
  const cwd = resolveAntigravityCwd(payload, meta);
  const project = resolveProject(cwd, cfg.machineId);

  db.upsertProject({
    id: project.id,
    machine_id: cfg.machineId,
    name: project.name,
    root_path: project.rootPath,
    repo_remote: project.repoRemote,
    created_at_ms: nowMs,
    updated_at_ms: nowMs,
  });

  const sessionId = `ag:${conversationId}`;
  const parentSessionId = meta?.parentConversationId ? `ag:${meta.parentConversationId}` : null;
  db.upsertSession({
    id: sessionId,
    machine_id: cfg.machineId,
    project_id: project.id,
    agent: "antigravity",
    mode: "antigravity",
    git_branch: project.gitBranch,
    session_name: meta?.title ?? null,
    is_subagent: parentSessionId ? 1 : 0,
    parent_session_id: parentSessionId,
    is_ephemeral: 0,
    started_at_ms: nowMs,
    ended_at_ms: null,
    updated_at_ms: nowMs,
  });
  return { sessionId, meta, cwd };
}

function pulseAgRun(db: TelemetryDb, run: AntigravityRunState, nowMs: number): void {
  run.lastHeartbeatMs = Math.max(run.lastHeartbeatMs, nowMs);
  const slices = splitRunAcrossMidnights(run.startedAtMs, nowMs);
  db.updateRunHeartbeat(
    run.runId,
    run.lastHeartbeatMs,
    0,
    slices.reduce((sum, s) => sum + s.activeMs, 0),
    nowMs,
  );
}

export async function handleAntigravityHook(
  eventName: string,
  payload: Record<string, unknown>,
  db: TelemetryDb,
  cfg: TelemetryConfig,
  opts: { nowMs?: number; summariesDbPath?: string } = {},
): Promise<AntigravityHookResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const stdout: Record<string, unknown> =
    eventName === "PreToolUse" || eventName === "Stop" ? { decision: "allow" } : {};

  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  if (!conversationId) {
    return { stdout, shouldBackgroundSync: false };
  }

  const runKey = `ag:run:${conversationId}`;
  const summariesDbPath = resolveSummariesDbPath(payload, opts.summariesDbPath);

  switch (eventName) {
    case "SessionStart": {
      ensureAgSession(db, cfg, conversationId, payload, nowMs, summariesDbPath);
      return { stdout, shouldBackgroundSync: false };
    }

    case "PreInvocation": {
      const { sessionId } = ensureAgSession(db, cfg, conversationId, payload, nowMs, summariesDbPath);
      const invocationNum = typeof payload.invocationNum === "number" ? payload.invocationNum : 0;
      const existing = db.getHookState<AntigravityRunState>(runKey);

      if (invocationNum === 0 || !existing) {
        if (existing) {
          const slices = splitRunAcrossMidnights(existing.startedAtMs, nowMs);
          db.upsertAgentRun({
            id: existing.runId,
            machine_id: cfg.machineId,
            session_id: sessionId,
            pid: null,
            status: "interrupted",
            started_at_ms: existing.startedAtMs,
            ended_at_ms: nowMs,
            last_heartbeat_ms: Math.max(existing.lastHeartbeatMs, nowMs),
            ui_wait_ms: 0,
            active_ms: slices.reduce((sum, s) => sum + s.activeMs, 0),
            updated_at_ms: nowMs,
          });
          db.replaceRunDailySlices(existing.runId, cfg.machineId, sessionId, slices, nowMs);
        }

        const runState: AntigravityRunState = {
          runId: randomUUID(),
          sessionId,
          startedAtMs: nowMs,
          lastHeartbeatMs: nowMs,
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
      } else {
        pulseAgRun(db, existing, nowMs);
        db.setHookState(runKey, existing, nowMs);
      }
      return { stdout, shouldBackgroundSync: false };
    }

    case "PreToolUse": {
      ensureAgSession(db, cfg, conversationId, payload, nowMs, summariesDbPath);
      const runState = db.getHookState<AntigravityRunState>(runKey);
      if (runState) {
        pulseAgRun(db, runState, nowMs);
        db.setHookState(runKey, runState, nowMs);
      }
      const toolCall = isRecord(payload.toolCall) ? payload.toolCall : null;
      const toolCallId = toolCall && typeof toolCall.id === "string" ? toolCall.id.trim() : "";
      const toolName = toolCall && typeof toolCall.name === "string" && toolCall.name.trim()
        ? toolCall.name.trim()
        : "unknown";
      if (toolCallId) {
        db.setHookState(
          `ag:tool:${conversationId}:${toolCallId}`,
          { toolName, startedAtMs: nowMs } satisfies AntigravityToolState,
          nowMs,
        );
      }
      return { stdout, shouldBackgroundSync: false };
    }

    case "PostToolUse": {
      const { sessionId } = ensureAgSession(db, cfg, conversationId, payload, nowMs, summariesDbPath);
      const runState = db.getHookState<AntigravityRunState>(runKey);
      if (runState) {
        pulseAgRun(db, runState, nowMs);
        db.setHookState(runKey, runState, nowMs);
      }
      const toolCall = isRecord(payload.toolCall) ? payload.toolCall : null;
      const toolCallId =
        toolCall && typeof toolCall.id === "string" && toolCall.id.trim()
          ? toolCall.id.trim()
          : randomUUID();
      const toolKey = `ag:tool:${conversationId}:${toolCallId}`;
      const prevTool = db.getHookState<AntigravityToolState>(toolKey);
      if (prevTool) db.deleteHookState(toolKey);
      const toolName =
        (toolCall && typeof toolCall.name === "string" && toolCall.name.trim()) ||
        prevTool?.toolName ||
        "unknown";
      const durationMs =
        prevTool && nowMs >= prevTool.startedAtMs ? Math.max(0, nowMs - prevTool.startedAtMs) : null;
      const isError = typeof payload.error === "string" && payload.error.trim().length > 0 ? 1 : 0;

      db.insertToolCall({
        id: `ag:${conversationId}:${toolCallId}`,
        machine_id: cfg.machineId,
        session_id: sessionId,
        local_date: toLocalDate(nowMs),
        tool_call_id: toolCallId,
        parent_tool_call_id: null,
        tool_name: toolName,
        duration_ms: durationMs,
        is_error: isError,
        blocked: 0,
        created_at_ms: nowMs,
      });
      return { stdout, shouldBackgroundSync: false };
    }

    case "PostInvocation": {
      const runState = db.getHookState<AntigravityRunState>(runKey);
      if (runState) {
        pulseAgRun(db, runState, nowMs);
        db.setHookState(runKey, runState, nowMs);
      }
      return { stdout, shouldBackgroundSync: false };
    }

    case "Stop": {
      const { sessionId, meta, cwd } = ensureAgSession(db, cfg, conversationId, payload, nowMs, summariesDbPath);
      const runState = db.getHookState<AntigravityRunState>(runKey);
      if (runState) {
        const endMs = Math.max(runState.startedAtMs, nowMs);
        const slices = splitRunAcrossMidnights(runState.startedAtMs, endMs);
        const status = payload.terminationReason === "USER_CANCELED" ? "aborted" : "completed";
        db.upsertAgentRun({
          id: runState.runId,
          machine_id: cfg.machineId,
          session_id: sessionId,
          pid: null,
          status,
          started_at_ms: runState.startedAtMs,
          ended_at_ms: endMs,
          last_heartbeat_ms: Math.max(runState.lastHeartbeatMs, endMs),
          ui_wait_ms: 0,
          active_ms: slices.reduce((sum, s) => sum + s.activeMs, 0),
          updated_at_ms: endMs,
        });
        db.replaceRunDailySlices(runState.runId, cfg.machineId, sessionId, slices, endMs);
        db.deleteHookState(runKey);
      }

      const transcriptPath = typeof payload.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
      if (transcriptPath && existsSync(transcriptPath)) {
        await syncAntigravityTranscript(db, cfg, conversationId, transcriptPath, {
          includeTranscriptTools: false,
          workspacePath: cwd,
          title: meta?.title ?? null,
          parentConversationId: meta?.parentConversationId ?? null,
          summariesDbPath,
        });
      }

      return { stdout, shouldBackgroundSync: true };
    }

    default:
      return { stdout, shouldBackgroundSync: false };
  }
}

async function importAntigravityRoot(
  db: TelemetryDb | null,
  cfg: TelemetryConfig,
  rootDir: string,
  opts: { dryRun?: boolean; force?: boolean },
  stats: AntigravityStats,
  projectCache: Map<string, ResolvedProject>,
  pricing: PricingCatalog,
): Promise<void> {
  const brainDir = join(rootDir, "brain");
  const summariesDbPath = join(rootDir, "conversation_summaries.db");
  if (!existsSync(brainDir)) return;

  const summaries = loadAntigravitySummaries(summariesDbPath);

  const entries = readdirSync(brainDir, { withFileTypes: true });
  const candidates: Array<{ convId: string; txPath: string; firstTs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const convId = entry.name;
    const txPath = join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
    if (!existsSync(txPath)) continue;
    let firstTs = 0;
    let linesRead = 0;
    await readJsonlFile(txPath, (line) => {
      linesRead += 1;
      try {
        const obj = JSON.parse(line) as unknown;
        if (isRecord(obj)) {
          const ts = parseTs(obj.created_at, 0);
          if (ts > 0) firstTs = ts;
        }
      } catch {}
      if (firstTs > 0 || linesRead >= 10) return false;
    });
    if (firstTs === 0) {
      try {
        firstTs = Math.round(statSync(txPath).mtimeMs);
      } catch {}
    }
    candidates.push({ convId, txPath, firstTs });
  }
  candidates.sort((a, b) => a.firstTs - b.firstTs || a.convId.localeCompare(b.convId));

  for (const { convId, txPath } of candidates) {
    const meta = summaries.get(convId);
    try {
      const s = await syncAntigravityTranscript(db, cfg, convId, txPath, {
        includeTranscriptTools: true,
        workspacePath: meta?.workspacePath ?? null,
        title: meta?.title ?? null,
        parentConversationId: meta?.parentConversationId ?? null,
        summariesDbPath,
        dryRun: opts.dryRun,
        force: opts.force,
        projectCache,
        pricing,
      });
      stats.sessionsImported += s.sessionsImported;
      stats.promptsInserted += s.promptsInserted;
      stats.llmCallsInserted += s.llmCallsInserted;
      stats.toolCallsInserted += s.toolCallsInserted;
      stats.agentRunsInserted += s.agentRunsInserted;
      stats.skippedUnchanged += s.skippedUnchanged;
      stats.badLines += s.badLines;
      stats.errors.push(...s.errors);
    } catch (err) {
      stats.errors.push(`${txPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export async function importAntigravitySessions(
  db: TelemetryDb | null,
  cfg: TelemetryConfig,
  opts: {
    antigravityDir?: string;
    dryRun?: boolean;
    force?: boolean;
  } = {},
): Promise<AntigravityStats> {
  const stats = makeEmptyStats();
  const rootDirs = opts.antigravityDir
    ? [opts.antigravityDir]
    : antigravityDataDirs().filter((dir) => existsSync(join(dir, "brain")));
  if (rootDirs.length === 0) return stats;

  const projectCache = new Map<string, ResolvedProject>();
  const pricing = loadPricingCatalog(cfg);
  for (const rootDir of rootDirs) {
    await importAntigravityRoot(db, cfg, rootDir, opts, stats, projectCache, pricing);
  }
  return stats;
}

export function extractConversationIdFromTranscript(transcriptPath: string): string {
  // Expected: .../brain/<conversationId>/.system_generated/logs/transcript.jsonl
  return basename(dirname(dirname(dirname(resolve(transcriptPath)))));
}
