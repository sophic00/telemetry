import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TelemetryConfig } from "../../core/src/config.ts";
import type { TelemetryDb } from "../../core/src/db.ts";
import { loadPricingCatalog, type PricingCatalog } from "../../core/src/pricing.ts";
import { resolveProject, type ResolvedProject } from "../../core/src/project.ts";
import { splitRunAcrossMidnights, toLocalDate } from "../../core/src/time.ts";

export interface OpenCodeImportStats {
  sessionsScanned: number;
  sessionsImported: number;
  subagentsImported: number;
  promptsInserted: number;
  llmCallsInserted: number;
  toolCallsInserted: number;
  agentRunsUpserted: number;
  errors: string[];
}

interface OpenCodeCursor {
  lastUpdatedMs: number;
}

interface OpenCodeSessionRow {
  id: string;
  parent_id: string | null;
  fork_session_id: string | null;
  fork_boundary: string | null;
  directory: string;
  title: string | null;
  agent: string | null;
  time_created: number;
  time_updated: number;
  time_idle: number | null;
}

interface OpenCodeMessageRow {
  id: string;
  type: string;
  seq: number;
  time_created: number;
  data: string;
}

interface OpenCodeToolPartRow {
  message_id: string;
  ordinal: number;
  call_id: string | null;
  time_created: number;
  data: string;
}

const MAX_TURN_TAIL_MS = 10 * 60_000;
const MAX_IDLE_GAP_MS = 10 * 60_000;
const MAX_RUN_GAP_MS = 15 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function defaultOpenCodeDbPath(): string {
  return join(homedir(), ".local", "share", "opencode", "opencode.db");
}

function resolveForkCutoff(
  s: OpenCodeSessionRow,
  selectMessageSeq: ReturnType<DatabaseSync["prepare"]>,
): { kind: "none" } | { kind: "seq"; seq: number; inclusive: boolean } | { kind: "time"; createdBeforeMs: number } {
  if (!s.fork_session_id) return { kind: "none" };
  if (s.fork_boundary) {
    try {
      const parsed = JSON.parse(s.fork_boundary) as unknown;
      if (isRecord(parsed) && typeof parsed.messageID === "string" && parsed.messageID.trim()) {
        const boundaryRow = selectMessageSeq.get(s.fork_session_id, parsed.messageID.trim()) as
          | { seq: number }
          | undefined;
        if (boundaryRow && typeof boundaryRow.seq === "number" && Number.isFinite(boundaryRow.seq)) {
          return {
            kind: "seq",
            seq: boundaryRow.seq,
            inclusive: parsed.type !== "before",
          };
        }
      }
    } catch {
      // Fall back to fork creation timestamp below.
    }
  }
  return { kind: "time", createdBeforeMs: s.time_created };
}

export async function importOpenCodeSessions(
  db: TelemetryDb | null,
  cfg: TelemetryConfig,
  opts: {
    openCodeDbPath?: string;
    full?: boolean;
    dryRun?: boolean;
    pricing?: PricingCatalog;
  } = {},
): Promise<OpenCodeImportStats> {
  const ocDbPath = opts.openCodeDbPath ?? defaultOpenCodeDbPath();
  const stats: OpenCodeImportStats = {
    sessionsScanned: 0,
    sessionsImported: 0,
    subagentsImported: 0,
    promptsInserted: 0,
    llmCallsInserted: 0,
    toolCallsInserted: 0,
    agentRunsUpserted: 0,
    errors: [],
  };
  if (!existsSync(ocDbPath)) return stats;

  const cursorKey = "opencode:db";
  const prevCursor = !opts.full ? db?.getImporterCursor<OpenCodeCursor>(cursorKey) ?? null : null;
  const sinceMs = prevCursor ? prevCursor.lastUpdatedMs : 0;

  let ro: DatabaseSync | null = null;
  try {
    ro = new DatabaseSync(ocDbPath, { readOnly: true });
    const hasSessionV2 = ro
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'")
      .get();
    if (!hasSessionV2) {
      stats.errors.push("opencode.db missing session_v2 table");
      return stats;
    }

    const sessionCols = new Set(
      (ro.prepare("PRAGMA table_info(session_v2)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const forkSessionCol = sessionCols.has("fork_session_id") ? "fork_session_id" : "NULL AS fork_session_id";
    const forkBoundaryCol = sessionCols.has("fork_boundary") ? "fork_boundary" : "NULL AS fork_boundary";

    const sessions = ro
      .prepare(
        `SELECT id, parent_id, ${forkSessionCol}, ${forkBoundaryCol},
                directory, title, agent, time_created, time_updated, time_idle
         FROM session_v2
         WHERE time_updated >= ?
         ORDER BY (parent_id IS NOT NULL) ASC, time_created ASC`,
      )
      .all(sinceMs) as unknown as OpenCodeSessionRow[];

    stats.sessionsScanned = sessions.length;
    if (sessions.length === 0) return stats;

    const selectMessages = ro.prepare(
      `SELECT id, type, seq, time_created, data
       FROM session_message
       WHERE session_id = ?
       ORDER BY seq ASC, time_created ASC`,
    );
    const selectMessageSeq = ro.prepare(
      `SELECT seq FROM session_message WHERE session_id = ? AND id = ? LIMIT 1`,
    );
    const selectToolParts = ro.prepare(
      `SELECT message_id, ordinal, call_id, time_created, data
       FROM session_part
       WHERE session_id = ? AND type = 'tool'
       ORDER BY time_created ASC`,
    );

    const pricing = opts.pricing ?? loadPricingCatalog(cfg);
    const projectCache = new Map<string, ResolvedProject>();
    let maxUpdatedMs = sinceMs;

    for (const s of sessions) {
      if (s.time_updated > maxUpdatedMs) maxUpdatedMs = s.time_updated;

      const messages = selectMessages.all(s.id) as unknown as OpenCodeMessageRow[];
      const toolParts = selectToolParts.all(s.id) as unknown as OpenCodeToolPartRow[];
      const forkCutoff = resolveForkCutoff(s, selectMessageSeq);

      const skippedForkMessageIds = new Set<string>();
      const ownMessages: OpenCodeMessageRow[] = [];
      for (const m of messages) {
        const isCopiedForkAncestor =
          forkCutoff.kind === "seq"
            ? forkCutoff.inclusive
              ? m.seq <= forkCutoff.seq
              : m.seq < forkCutoff.seq
            : forkCutoff.kind === "time"
              ? m.time_created < forkCutoff.createdBeforeMs
              : false;
        if (isCopiedForkAncestor) {
          skippedForkMessageIds.add(m.id);
          continue;
        }
        ownMessages.push(m);
      }

      const tools: Array<{
        id: string;
        toolCallId: string;
        toolName: string;
        durationMs: number | null;
        isError: number;
        createdAtMs: number;
      }> = [];
      const skippedForkToolIds: string[] = [];
      const maxToolEndByMsgId = new Map<string, number>();

      for (const tp of toolParts) {
        const toolCallId = tp.call_id && tp.call_id.trim() ? tp.call_id.trim() : `${tp.message_id}:${tp.ordinal}`;
        const toolRowId = `oc:${s.id}:${toolCallId}`;
        if (
          skippedForkMessageIds.has(tp.message_id) ||
          (forkCutoff.kind === "time" && tp.time_created < forkCutoff.createdBeforeMs)
        ) {
          skippedForkToolIds.push(toolRowId);
          continue;
        }

        let data: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(tp.data) as unknown;
          if (isRecord(parsed)) data = parsed;
        } catch {
          continue;
        }
        const timeObj = isRecord(data.time) ? data.time : null;
        const createdMs = num(timeObj?.created) || tp.time_created;
        const ranMs = num(timeObj?.ran) || createdMs;
        const completedMs = num(timeObj?.completed) || ranMs;
        const toolEndMs = Math.max(createdMs, ranMs, completedMs);
        if (toolEndMs > (maxToolEndByMsgId.get(tp.message_id) ?? 0)) {
          maxToolEndByMsgId.set(tp.message_id, toolEndMs);
        }

        const stateObj = isRecord(data.state) ? data.state : null;
        const status = stateObj && typeof stateObj.status === "string" ? stateObj.status : "";
        if (status !== "completed" && status !== "error") continue;

        const durationMs =
          timeObj && typeof timeObj.completed === "number" && completedMs >= ranMs
            ? Math.round(completedMs - ranMs)
            : null;
        const toolName = typeof data.name === "string" && data.name.trim() ? data.name.trim() : "unknown";

        tools.push({
          id: toolRowId,
          toolCallId,
          toolName,
          durationMs,
          isError: status === "error" ? 1 : 0,
          createdAtMs: createdMs,
        });
      }

      const prompts: Array<{ id: string; charCount: number; imageCount: number; ts: number }> = [];
      const llmCalls: Array<{
        id: string;
        source: string;
        provider: string;
        modelId: string;
        thinkingLevel: string | null;
        stopReason: string | null;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        reasoningTokens: number;
        totalTokens: number;
        costInput: number;
        costOutput: number;
        costCacheRead: number;
        costCacheWrite: number;
        costTotal: number;
        costFromProvider: number;
        durationMs: number | null;
        createdAtMs: number;
      }> = [];
      const runs: Array<{ id: string; startMs: number; endMs: number; status: string }> = [];

      let curRunId: string | null = null;
      let curRunStart: number | null = null;
      let curRunEnd: number | null = null;

      const flushRun = (status: string) => {
        if (curRunId && curRunStart !== null && curRunEnd !== null) {
          runs.push({
            id: curRunId,
            startMs: curRunStart,
            endMs: Math.max(curRunStart, curRunEnd),
            status,
          });
        }
        curRunId = null;
        curRunStart = null;
        curRunEnd = null;
      };

      for (const m of ownMessages) {
        let data: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(m.data) as unknown;
          if (isRecord(parsed)) data = parsed;
        } catch {
          continue;
        }
        const timeObj = isRecord(data.time) ? data.time : null;
        const createdMs = num(timeObj?.created) || m.time_created;
        const streamedMs =
          timeObj && typeof timeObj.streamed === "number" && Number.isFinite(timeObj.streamed)
            ? timeObj.streamed
            : null;
        const completedMs = num(timeObj?.completed) || createdMs;

        if (m.type === "user") {
          const text = typeof data.text === "string" ? data.text : "";
          const files = Array.isArray(data.files) ? data.files : [];
          prompts.push({
            id: `oc:prompt:${s.id}:${m.id}`,
            charCount: text.length,
            imageCount: files.length,
            ts: createdMs,
          });
          flushRun("completed");
          curRunId = `oc:run:${s.id}:${m.id}`;
          curRunStart = createdMs;
          curRunEnd = createdMs;
          continue;
        }

        if (m.type === "idle") {
          // Only extend run end to `idle` if it arrived shortly after the last active turn;
          // a delayed recovery `idle` after sleep/restart must not inflate active hours.
          if (curRunEnd !== null && createdMs >= curRunEnd && createdMs - curRunEnd <= MAX_IDLE_GAP_MS) {
            curRunEnd = createdMs;
          }
          const outcome = typeof data.outcome === "string" ? data.outcome : "";
          flushRun(outcome === "error" || outcome === "aborted" || outcome === "failed" ? "aborted" : "completed");
          continue;
        }

        if (m.type === "assistant" || m.type === "compaction") {
          const tokens = isRecord(data.tokens) ? data.tokens : null;
          const finish = typeof data.finish === "string" ? data.finish : null;
          const hasCompleted = Boolean(timeObj && typeof timeObj.completed === "number");
          const rawIn = tokens ? Math.max(0, Math.round(num(tokens.input))) : 0;
          const rawOut = tokens ? Math.max(0, Math.round(num(tokens.output))) : 0;
          const reasoning = tokens ? Math.max(0, Math.round(num(tokens.reasoning))) : 0;
          const cacheObj = tokens && isRecord(tokens.cache) ? tokens.cache : null;
          const cacheRead = cacheObj ? Math.max(0, Math.round(num(cacheObj.read))) : 0;
          const cacheWrite = cacheObj ? Math.max(0, Math.round(num(cacheObj.write))) : 0;

          // Skip unfinished streaming rows.
          if (!hasCompleted && !finish && rawIn + rawOut + reasoning + cacheRead + cacheWrite === 0) {
            continue;
          }

          // CRITICAL: OpenCode stores `tokens.reasoning` separately from `tokens.output`.
          // Shared schema requires `output_tokens` to include reasoning tokens.
          const outputTokens = rawOut + reasoning;
          const totalTokens = rawIn + outputTokens + cacheRead + cacheWrite;
          const modelObj = isRecord(data.model) ? data.model : null;
          const provider =
            modelObj && typeof modelObj.providerID === "string" && modelObj.providerID
              ? modelObj.providerID
              : "opencode";
          const modelId =
            modelObj && typeof modelObj.id === "string" && modelObj.id ? modelObj.id : "unknown";
          const thinkingLevel =
            modelObj && typeof modelObj.variant === "string" && modelObj.variant
              ? modelObj.variant
              : null;

          // Prefer `time.streamed` for LLM response duration so permission/sleep waits
          // before `time.completed` do not inflate call latency.
          const llmEndMs =
            streamedMs !== null && streamedMs >= createdMs
              ? streamedMs
              : hasCompleted && completedMs >= createdMs
                ? completedMs
                : null;
          const durationMs =
            llmEndMs !== null && createdMs > 0 ? Math.round(llmEndMs - createdMs) : null;

          const providerCost = Math.max(0, num(data.cost));
          let costInput = 0;
          let costOutput = 0;
          let costCacheRead = 0;
          let costCacheWrite = 0;
          let costTotal = providerCost;
          let costFromProvider = providerCost > 0 ? 1 : 0;

          if (costTotal === 0 && totalTokens > 0) {
            const est = pricing.estimate(
              provider,
              modelId,
              {
                inputTokens: rawIn,
                outputTokens,
                cacheReadTokens: cacheRead,
                cacheWriteTokens: cacheWrite,
              },
              { createdAtMs: createdMs },
            );
            if (est) {
              costInput = est.costInput;
              costOutput = est.costOutput;
              costCacheRead = est.costCacheRead;
              costCacheWrite = est.costCacheWrite;
              costTotal = est.costTotal;
              costFromProvider = 0;
            }
          }

          llmCalls.push({
            id: `oc:llm:${s.id}:${m.id}`,
            source: m.type === "compaction" ? "compaction" : "assistant",
            provider,
            modelId,
            thinkingLevel,
            stopReason: finish ?? (m.type === "compaction" ? "compaction" : null),
            inputTokens: rawIn,
            outputTokens,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            reasoningTokens: reasoning,
            totalTokens,
            costInput,
            costOutput,
            costCacheRead,
            costCacheWrite,
            costTotal,
            costFromProvider,
            durationMs,
            createdAtMs: createdMs,
          });

          // Split across large crash/resume idle gaps so multi-day pauses don't count as active time.
          if (curRunId && curRunEnd !== null && createdMs > curRunEnd && createdMs - curRunEnd > MAX_RUN_GAP_MS) {
            flushRun("interrupted");
          }
          if (!curRunId) {
            curRunId = `oc:run:${s.id}:${m.id}`;
            curRunStart = createdMs;
          }

          // Bound the tail between stream/tool completion and `time.completed` to exclude
          // long permission/sleep waits from active run duration.
          const baseEndMs = Math.max(createdMs, streamedMs ?? createdMs, maxToolEndByMsgId.get(m.id) ?? 0);
          const turnActiveEndMs =
            hasCompleted && completedMs >= baseEndMs && completedMs - baseEndMs <= MAX_TURN_TAIL_MS
              ? completedMs
              : baseEndMs;
          curRunEnd = Math.max(curRunEnd ?? turnActiveEndMs, turnActiveEndMs);
        }
      }
      flushRun(s.time_idle ? "completed" : "interrupted");

      if (opts.dryRun || !db) {
        stats.sessionsImported += s.parent_id ? 0 : 1;
        stats.subagentsImported += s.parent_id ? 1 : 0;
        stats.promptsInserted += prompts.length;
        stats.llmCallsInserted += llmCalls.length;
        stats.toolCallsInserted += tools.length;
        stats.agentRunsUpserted += runs.length;
        continue;
      }

      const dirPath = s.directory || process.cwd();
      let project = projectCache.get(dirPath);
      if (!project) {
        project = resolveProject(dirPath, cfg.machineId);
        projectCache.set(dirPath, project);
      }

      const ocSessionId = `oc:${s.id}`;
      const parentSessionId = s.parent_id ? `oc:${s.parent_id}` : null;
      const endedAtMs = s.time_idle ?? s.time_updated;

      db.db.exec("BEGIN IMMEDIATE");
      try {
        const dirtyDates = new Set<string>();
        const replaceDates = new Set<string>();

        // If this is a forked session, prune any previously-imported ancestor duplicates.
        if (skippedForkMessageIds.size > 0) {
          const delPrompt = db.db.prepare("DELETE FROM prompts WHERE id = ? RETURNING local_date");
          const delLlm = db.db.prepare("DELETE FROM llm_calls WHERE id = ? RETURNING local_date");
          for (const skippedId of skippedForkMessageIds) {
            for (const row of delPrompt.all(`oc:prompt:${s.id}:${skippedId}`) as Array<{ local_date: string }>) {
              replaceDates.add(row.local_date);
            }
            for (const row of delLlm.all(`oc:llm:${s.id}:${skippedId}`) as Array<{ local_date: string }>) {
              replaceDates.add(row.local_date);
            }
          }
          if (skippedForkToolIds.length > 0) {
            const delTool = db.db.prepare("DELETE FROM tool_calls WHERE id = ? RETURNING local_date");
            for (const toolId of skippedForkToolIds) {
              for (const row of delTool.all(toolId) as Array<{ local_date: string }>) {
                replaceDates.add(row.local_date);
              }
            }
          }
        }

        db.upsertProject({
          id: project.id,
          machine_id: cfg.machineId,
          name: project.name,
          root_path: project.rootPath,
          repo_remote: project.repoRemote,
          created_at_ms: s.time_created,
          updated_at_ms: s.time_updated,
        });

        db.upsertSession({
          id: ocSessionId,
          machine_id: cfg.machineId,
          project_id: project.id,
          agent: "opencode",
          mode: s.agent && s.agent.trim() ? s.agent.trim() : "tui",
          git_branch: project.gitBranch,
          session_name: s.title && s.title.trim() ? s.title.trim() : null,
          is_subagent: parentSessionId ? 1 : 0,
          parent_session_id: parentSessionId,
          is_ephemeral: 0,
          started_at_ms: s.time_created,
          ended_at_ms: endedAtMs,
          updated_at_ms: s.time_updated,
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
              p.id,
              cfg.machineId,
              ocSessionId,
              localDate,
              "opencode",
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

        for (const l of llmCalls) {
          const localDate = toLocalDate(l.createdAtMs);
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
              l.id,
              cfg.machineId,
              ocSessionId,
              localDate,
              l.source,
              l.provider,
              l.modelId,
              l.modelId,
              l.thinkingLevel,
              l.stopReason,
              l.inputTokens,
              l.outputTokens,
              l.cacheReadTokens,
              l.cacheWriteTokens,
              l.reasoningTokens,
              l.totalTokens,
              l.costInput,
              l.costOutput,
              l.costCacheRead,
              l.costCacheWrite,
              l.costTotal,
              l.costFromProvider,
              l.durationMs,
              0,
              l.createdAtMs,
            );
          if (info.changes > 0) {
            stats.llmCallsInserted += 1;
            dirtyDates.add(localDate);
          }
        }

        for (const t of tools) {
          const localDate = toLocalDate(t.createdAtMs);
          const info = db.db
            .prepare(
              `INSERT OR IGNORE INTO tool_calls (
                 id, machine_id, session_id, local_date, tool_call_id,
                 parent_tool_call_id, tool_name, duration_ms, is_error, blocked, created_at_ms
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              t.id,
              cfg.machineId,
              ocSessionId,
              localDate,
              t.toolCallId,
              null,
              t.toolName,
              t.durationMs,
              t.isError,
              0,
              t.createdAtMs,
            );
          if (info.changes > 0) {
            stats.toolCallsInserted += 1;
            dirtyDates.add(localDate);
          }
        }

        const selectOldSliceDates = db.db.prepare(
          "SELECT DISTINCT local_date FROM agent_run_daily_slices WHERE run_id = ?",
        );
        const deleteSlices = db.db.prepare("DELETE FROM agent_run_daily_slices WHERE run_id = ?");
        const insertSlice = db.db.prepare(
          `INSERT INTO agent_run_daily_slices (
             run_id, local_date, machine_id, session_id, active_ms, ui_wait_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );

        // Remove orphaned runs for this session (e.g., pre-fork ancestor runs from an older import).
        const currentRunIds = new Set(runs.map((r) => r.id));
        const existingRuns = db.db
          .prepare("SELECT id FROM agent_runs WHERE session_id = ?")
          .all(ocSessionId) as Array<{ id: string }>;
        const deleteRun = db.db.prepare("DELETE FROM agent_runs WHERE id = ?");
        for (const er of existingRuns) {
          if (!currentRunIds.has(er.id)) {
            const staleDates = (selectOldSliceDates.all(er.id) as Array<{ local_date: string }>).map(
              (row) => row.local_date,
            );
            deleteSlices.run(er.id);
            deleteRun.run(er.id);
            for (const d of staleDates) replaceDates.add(d);
          }
        }

        for (const r of runs) {
          const slices = splitRunAcrossMidnights(r.startMs, r.endMs);
          const activeMs = slices.reduce((sum, sl) => sum + sl.activeMs, 0);
          db.upsertAgentRun({
            id: r.id,
            machine_id: cfg.machineId,
            session_id: ocSessionId,
            pid: null,
            status: r.status,
            started_at_ms: r.startMs,
            ended_at_ms: r.endMs,
            last_heartbeat_ms: r.endMs,
            ui_wait_ms: 0,
            active_ms: activeMs,
            updated_at_ms: r.endMs,
          });
          const oldDates = (selectOldSliceDates.all(r.id) as Array<{ local_date: string }>).map(
            (row) => row.local_date,
          );
          const newDateSet = new Set(slices.map((sl) => sl.localDate));
          deleteSlices.run(r.id);
          for (const sl of slices) {
            insertSlice.run(r.id, sl.localDate, cfg.machineId, ocSessionId, sl.activeMs, sl.uiWaitMs, r.endMs);
            dirtyDates.add(sl.localDate);
          }
          for (const oldDate of oldDates) {
            if (!newDateSet.has(oldDate)) {
              replaceDates.add(oldDate);
            }
          }
          stats.agentRunsUpserted += 1;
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
          db.markDirty("session", ocSessionId, nowMs);
        }

        db.db.exec("COMMIT");
      } catch (err) {
        db.db.exec("ROLLBACK");
        throw err;
      }

      stats.sessionsImported += s.parent_id ? 0 : 1;
      stats.subagentsImported += s.parent_id ? 1 : 0;
    }

    if (!opts.dryRun && db) {
      db.setImporterCursor(cursorKey, { lastUpdatedMs: maxUpdatedMs } satisfies OpenCodeCursor, Date.now());
    }
  } catch (err) {
    stats.errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    try {
      ro?.close();
    } catch {
      // Ignore close errors.
    }
  }

  return stats;
}
