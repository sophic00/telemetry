import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EstimateOptions, EstimatedCost, TokenCountsForPricing } from "./pricing.ts";
import { LOCAL_ONLY_SCHEMA_SQL, SHARED_SCHEMA_SQL } from "./schema.ts";
import { splitRunAcrossMidnights, type DailyRunSlice } from "./time.ts";

export interface ProjectRow {
  id: string;
  machine_id: string;
  name: string;
  root_path: string;
  repo_remote: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface SessionRow {
  id: string;
  machine_id: string;
  project_id: string;
  agent?: string;
  mode: string;
  git_branch: string | null;
  session_name: string | null;
  is_subagent: number;
  parent_session_id: string | null;
  is_ephemeral: number;
  started_at_ms: number;
  ended_at_ms: number | null;
  updated_at_ms: number;
}

export interface PromptRow {
  id: string;
  machine_id: string;
  session_id: string;
  local_date: string;
  source: string;
  delivery_mode: string;
  char_count: number;
  image_count: number;
  created_at_ms: number;
}

export interface LlmCallRow {
  id: string;
  machine_id: string;
  session_id: string;
  local_date: string;
  source: string;
  provider: string;
  model_id: string;
  selected_model: string | null;
  thinking_level: string | null;
  stop_reason: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_input: number;
  cost_output: number;
  cost_cache_read: number;
  cost_cache_write: number;
  cost_total: number;
  cost_from_provider: number;
  duration_ms: number | null;
  deduped: number;
  created_at_ms: number;
}

export interface ToolCallRow {
  id: string;
  machine_id: string;
  session_id: string;
  local_date: string;
  tool_call_id: string;
  parent_tool_call_id: string | null;
  tool_name: string;
  duration_ms: number | null;
  is_error: number;
  blocked: number;
  created_at_ms: number;
}

export interface AgentRunRow {
  id: string;
  machine_id: string;
  session_id: string;
  pid: number | null;
  status: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  last_heartbeat_ms: number;
  ui_wait_ms: number;
  active_ms: number;
  updated_at_ms: number;
}

export interface AgentRunDailySliceRow {
  run_id: string;
  local_date: string;
  machine_id: string;
  session_id: string;
  active_ms: number;
  ui_wait_ms: number;
  updated_at_ms: number;
}

export interface TelemetryEventRow {
  id: string;
  machine_id: string;
  session_id: string | null;
  local_date: string;
  event_type: string;
  metadata_json: string | null;
  created_at_ms: number;
}

export type SyncDirtyKind = "project" | "session" | "day";
export const SYNC_KINDS = ["projects", "sessions", "days"] as const;
export type SyncPendingCounts = Record<(typeof SYNC_KINDS)[number], number>;

export interface SessionSummarySyncRow extends SessionRow {
  agent: string;
  prompts_count: number;
  llm_calls_count: number;
  total_tokens: number;
  cost_total: number;
  active_ms: number;
  first_local_date: string | null;
  last_local_date: string | null;
}

export interface ClearDaySyncEntry {
  machine_id: string;
  local_date: string;
}

export interface SessionDaySyncRow {
  local_date: string;
  machine_id: string;
  session_id: string;
  project_id: string;
  agent: string;
  has_prompts: number;
}

export interface DailyStatsSyncRow {
  local_date: string;
  machine_id: string;
  project_id: string;
  agent: string;
  prompts: number;
  llm_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_total: number;
  active_ms: number;
  ui_wait_ms: number;
  tool_calls: number;
  tool_leaf_calls: number;
  tool_errors: number;
  last_event_ms: number | null;
  updated_at_ms: number;
}

export interface DailyModelStatsSyncRow {
  local_date: string;
  machine_id: string;
  project_id: string;
  agent: string;
  provider: string;
  model_id: string;
  thinking_level: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_total: number;
  updated_at_ms: number;
}

export interface DailyToolStatsSyncRow {
  local_date: string;
  machine_id: string;
  project_id: string;
  agent: string;
  tool_name: string;
  total_calls: number;
  leaf_calls: number;
  nested_calls: number;
  errors: number;
  blocked: number;
  duration_ms_sum: number;
  duration_count: number;
  updated_at_ms: number;
}

export interface DirtyAckItem {
  kind: SyncDirtyKind;
  entityKey: string;
  dirtyVer: number;
}

export interface PendingSyncBatch {
  payload: {
    version: 2;
    projects: ProjectRow[];
    sessions: SessionSummarySyncRow[];
    clear_days: ClearDaySyncEntry[];
    session_days: SessionDaySyncRow[];
    daily_stats: DailyStatsSyncRow[];
    daily_model_stats: DailyModelStatsSyncRow[];
    daily_tool_stats: DailyToolStatsSyncRow[];
  };
  acked: DirtyAckItem[];
  totalRows: number;
}

export interface SyncRuntimeState {
  last_synced_at_ms: number | null;
  last_error: string | null;
  consecutive_failures: number;
  next_retry_at_ms: number;
}

interface DirtyRow {
  entity_key: string;
  dirty_ver: number;
  dirty_at_ms: number;
  replace_flag: number;
}

const MAX_DAY_BATCH_ROWS = 1_500;
const MAX_BACKOFF_MS = 30 * 60_000;
const BASE_BACKOFF_MS = 30_000;

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export class TelemetryDb {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
    `);
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(LOCAL_ONLY_SCHEMA_SQL);
    this.db.prepare("INSERT OR IGNORE INTO sync_runtime (id) VALUES (1)").run();

    const hasV1 = this.db
      .prepare("SELECT version FROM schema_migrations WHERE version = 1")
      .get() as { version: number } | undefined;

    if (!hasV1) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(SHARED_SCHEMA_SQL);
        const now = Date.now();
        const insertMig = this.db.prepare(
          "INSERT OR IGNORE INTO schema_migrations (version, applied_at_ms) VALUES (?, ?)",
        );
        insertMig.run(1, now);
        insertMig.run(2, now);
        insertMig.run(3, now);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
      return;
    }

    const hasV2 = this.db
      .prepare("SELECT version FROM schema_migrations WHERE version = 2")
      .get() as { version: number } | undefined;

    if (!hasV2) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const cols = this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === "agent")) {
          this.db.exec("ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'pi'");
        }
        this.db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent)");
        this.db
          .prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at_ms) VALUES (?, ?)")
          .run(2, Date.now());
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }

    const hasV3 = this.db
      .prepare("SELECT version FROM schema_migrations WHERE version = 3")
      .get() as { version: number } | undefined;

    if (!hasV3) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const now = Date.now();
        this.markAllDirtyForSync(now);
        this.db
          .prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at_ms) VALUES (?, ?)")
          .run(3, now);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
  }

  markDirty(kind: SyncDirtyKind, entityKey: string, nowMs = Date.now(), replaceFlag = false): void {
    if (!entityKey) return;
    this.db
      .prepare(
        `INSERT INTO sync_dirty (kind, entity_key, dirty_ver, dirty_at_ms, replace_flag)
         VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(kind, entity_key) DO UPDATE SET
           dirty_ver = sync_dirty.dirty_ver + 1,
           dirty_at_ms = MAX(sync_dirty.dirty_at_ms, excluded.dirty_at_ms),
           replace_flag = MAX(sync_dirty.replace_flag, excluded.replace_flag)`,
      )
      .run(kind, entityKey, nowMs, replaceFlag ? 1 : 0);
  }

  markAllDirtyForSync(nowMs = Date.now()): void {
    const projectIds = this.db.prepare("SELECT id FROM projects").all() as Array<{ id: string }>;
    for (const p of projectIds) {
      this.markDirty("project", p.id, nowMs, false);
    }

    this.markAllSessionsDirtyForSync(nowMs);

    const dates = this.db
      .prepare(
        `SELECT DISTINCT local_date FROM (
           SELECT local_date FROM prompts
           UNION
           SELECT local_date FROM llm_calls
           UNION
           SELECT local_date FROM tool_calls
           UNION
           SELECT local_date FROM agent_run_daily_slices
         )`,
      )
      .all() as Array<{ local_date: string }>;
    for (const d of dates) {
      this.markDirty("day", d.local_date, nowMs, true);
    }
  }

  markAllSessionsDirtyForSync(nowMs = Date.now()): void {
    const sessionIds = this.db.prepare("SELECT id FROM sessions").all() as Array<{ id: string }>;
    for (const s of sessionIds) {
      this.markDirty("session", s.id, nowMs, false);
    }
  }

  markSessionDatesDirty(sessionId: string, nowMs = Date.now(), replaceFlag = false): void {
    const dates = this.db
      .prepare(
        `SELECT DISTINCT local_date FROM (
           SELECT local_date FROM prompts WHERE session_id = ?
           UNION
           SELECT local_date FROM llm_calls WHERE session_id = ?
           UNION
           SELECT local_date FROM tool_calls WHERE session_id = ?
           UNION
           SELECT local_date FROM agent_run_daily_slices WHERE session_id = ?
         )`,
      )
      .all(sessionId, sessionId, sessionId, sessionId) as Array<{ local_date: string }>;
    for (const d of dates) {
      this.markDirty("day", d.local_date, nowMs, replaceFlag);
    }
  }

  upsertProject(row: ProjectRow): void {
    const info = this.db
      .prepare(
        `INSERT INTO projects (id, machine_id, name, root_path, repo_remote, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           root_path = excluded.root_path,
           repo_remote = COALESCE(excluded.repo_remote, projects.repo_remote),
           updated_at_ms = MAX(projects.updated_at_ms, excluded.updated_at_ms)
         WHERE projects.name != excluded.name
            OR projects.root_path != excluded.root_path
            OR (excluded.repo_remote IS NOT NULL AND projects.repo_remote IS NOT excluded.repo_remote)`,
      )
      .run(
        row.id,
        row.machine_id,
        row.name,
        row.root_path,
        row.repo_remote,
        row.created_at_ms,
        row.updated_at_ms,
      );
    if (info.changes > 0) {
      this.markDirty("project", row.id, row.updated_at_ms);
    }
  }

  upsertSession(row: SessionRow): void {
    const agent = row.agent && row.agent.trim().length > 0 ? row.agent.trim() : "pi";
    const prev = this.db
      .prepare("SELECT project_id, agent FROM sessions WHERE id = ?")
      .get(row.id) as { project_id: string; agent: string } | undefined;

    const info = this.db
      .prepare(
        `INSERT INTO sessions (
           id, machine_id, project_id, agent, mode, git_branch, session_name,
           is_subagent, parent_session_id, is_ephemeral,
           started_at_ms, ended_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           project_id = excluded.project_id,
           agent = excluded.agent,
           mode = excluded.mode,
           git_branch = COALESCE(excluded.git_branch, sessions.git_branch),
           session_name = COALESCE(excluded.session_name, sessions.session_name),
           is_subagent = MAX(sessions.is_subagent, excluded.is_subagent),
           parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
           is_ephemeral = excluded.is_ephemeral,
           ended_at_ms = COALESCE(excluded.ended_at_ms, sessions.ended_at_ms),
           updated_at_ms = MAX(sessions.updated_at_ms, excluded.updated_at_ms)
         WHERE sessions.project_id != excluded.project_id
            OR sessions.agent != excluded.agent
            OR sessions.mode != excluded.mode
            OR COALESCE(excluded.git_branch, sessions.git_branch) IS NOT sessions.git_branch
            OR COALESCE(excluded.session_name, sessions.session_name) IS NOT sessions.session_name
            OR MAX(sessions.is_subagent, excluded.is_subagent) != sessions.is_subagent
            OR COALESCE(excluded.parent_session_id, sessions.parent_session_id) IS NOT sessions.parent_session_id
            OR sessions.is_ephemeral != excluded.is_ephemeral
            OR COALESCE(excluded.ended_at_ms, sessions.ended_at_ms) IS NOT sessions.ended_at_ms`,
      )
      .run(
        row.id,
        row.machine_id,
        row.project_id,
        agent,
        row.mode,
        row.git_branch,
        row.session_name,
        row.is_subagent,
        row.parent_session_id,
        row.is_ephemeral,
        row.started_at_ms,
        row.ended_at_ms,
        row.updated_at_ms,
      );

    if (info.changes > 0) {
      this.markDirty("session", row.id, row.updated_at_ms);
      if (prev && (prev.project_id !== row.project_id || prev.agent !== agent)) {
        this.markSessionDatesDirty(row.id, row.updated_at_ms, true);
      }
    }
  }

  updateSessionName(sessionId: string, sessionName: string | null, updatedAtMs: number): void {
    const info = this.db
      .prepare(
        `UPDATE sessions
         SET session_name = ?, updated_at_ms = MAX(updated_at_ms, ?)
         WHERE id = ? AND session_name IS NOT ?`,
      )
      .run(sessionName, updatedAtMs, sessionId, sessionName);
    if (info.changes > 0) {
      this.markDirty("session", sessionId, updatedAtMs);
    }
  }

  endSession(sessionId: string, endedAtMs: number): void {
    const info = this.db
      .prepare(
        `UPDATE sessions
         SET ended_at_ms = ?, updated_at_ms = MAX(updated_at_ms, ?)
         WHERE id = ? AND ended_at_ms IS NULL`,
      )
      .run(endedAtMs, endedAtMs, sessionId);
    if (info.changes > 0) {
      this.markDirty("session", sessionId, endedAtMs);
    }
  }

  insertPrompt(row: PromptRow): void {
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO prompts (
           id, machine_id, session_id, local_date, source, delivery_mode,
           char_count, image_count, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.machine_id,
        row.session_id,
        row.local_date,
        row.source,
        row.delivery_mode,
        row.char_count,
        row.image_count,
        row.created_at_ms,
      );
    if (info.changes > 0) {
      this.markDirty("day", row.local_date, row.created_at_ms);
      this.markDirty("session", row.session_id, row.created_at_ms);
    }
  }

  insertLlmCall(row: LlmCallRow): void {
    const info = this.db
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
        row.id,
        row.machine_id,
        row.session_id,
        row.local_date,
        row.source,
        row.provider,
        row.model_id,
        row.selected_model,
        row.thinking_level,
        row.stop_reason,
        row.input_tokens,
        row.output_tokens,
        row.cache_read_tokens,
        row.cache_write_tokens,
        row.reasoning_tokens,
        row.total_tokens,
        row.cost_input,
        row.cost_output,
        row.cost_cache_read,
        row.cost_cache_write,
        row.cost_total,
        row.cost_from_provider,
        row.duration_ms,
        row.deduped,
        row.created_at_ms,
      );
    if (info.changes > 0) {
      this.markDirty("day", row.local_date, row.created_at_ms);
      this.markDirty("session", row.session_id, row.created_at_ms);
    }
  }

  hasChildSessionLlmCalls(parentSessionId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM llm_calls l
         INNER JOIN sessions s ON s.id = l.session_id
         WHERE s.parent_session_id = ?
           AND l.deduped = 0
         LIMIT 1`,
      )
      .get(parentSessionId) as { found: number } | undefined;
    return Boolean(row);
  }

  markParentSubagentUsageDeduped(parentSessionId: string): void {
    const affectedDates = this.db
      .prepare(
        `SELECT DISTINCT local_date
         FROM llm_calls
         WHERE session_id = ?
           AND source = 'usage_entry:subagent'
           AND deduped = 0`,
      )
      .all(parentSessionId) as Array<{ local_date: string }>;

    if (affectedDates.length === 0) return;

    const info = this.db
      .prepare(
        `UPDATE llm_calls
         SET deduped = 1
         WHERE session_id = ?
           AND source = 'usage_entry:subagent'
           AND deduped = 0`,
      )
      .run(parentSessionId);

    if (info.changes > 0) {
      const now = Date.now();
      for (const row of affectedDates) {
        this.markDirty("day", row.local_date, now, true);
      }
      this.markDirty("session", parentSessionId, now);
    }
  }

  insertToolCall(row: ToolCallRow): void {
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO tool_calls (
           id, machine_id, session_id, local_date, tool_call_id,
           parent_tool_call_id, tool_name, duration_ms, is_error, blocked, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.machine_id,
        row.session_id,
        row.local_date,
        row.tool_call_id,
        row.parent_tool_call_id,
        row.tool_name,
        row.duration_ms,
        row.is_error,
        row.blocked,
        row.created_at_ms,
      );
    if (info.changes > 0) {
      this.markDirty("day", row.local_date, row.created_at_ms);
      this.markDirty("session", row.session_id, row.created_at_ms);
    }
  }

  hasNonPrefixToolCalls(sessionId: string, excludedPrefix: string): boolean {
    const escaped = excludedPrefix.replace(/[\\%_]/g, "\\$&");
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM tool_calls
         WHERE session_id = ?
           AND id NOT LIKE ? ESCAPE '\\'
         LIMIT 1`,
      )
      .get(sessionId, `${escaped}%`) as { found: number } | undefined;
    return Boolean(row);
  }

  hasSessionAgentRuns(sessionId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM agent_runs WHERE session_id = ? LIMIT 1")
      .get(sessionId) as { found: number } | undefined;
    return Boolean(row);
  }

  hasLiveAgentRuns(sessionId: string, syntheticPrefix: string): boolean {
    const escaped = syntheticPrefix.replace(/[\\%_]/g, "\\$&");
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM agent_runs
         WHERE session_id = ?
           AND id NOT LIKE ? ESCAPE '\\'
         LIMIT 1`,
      )
      .get(sessionId, `${escaped}%`) as { found: number } | undefined;
    return Boolean(row);
  }

  hasOtherSessionDuplicateLlmCall(
    agent: string,
    excludeSessionId: string,
    createdAtMs: number,
    modelId: string,
    inputTokens: number,
    outputTokens: number,
    cacheReadTokens: number,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM llm_calls l
         INNER JOIN sessions s ON s.id = l.session_id
         WHERE s.agent = ?
           AND l.session_id != ?
           AND l.deduped = 0
           AND l.created_at_ms = ?
           AND l.model_id = ?
           AND l.input_tokens = ?
           AND l.output_tokens = ?
           AND l.cache_read_tokens = ?
         LIMIT 1`,
      )
      .get(agent, excludeSessionId, createdAtMs, modelId, inputTokens, outputTokens, cacheReadTokens) as
      | { found: number }
      | undefined;
    return Boolean(row);
  }

  repriceZeroCostLlmCalls(
    estimateFn: (
      provider: string,
      modelId: string,
      tokens: TokenCountsForPricing,
      opts?: EstimateOptions,
    ) => EstimatedCost | null,
    opts: { dryRun?: boolean; agents?: string[] } = {},
  ): { scanned: number; updated: number; totalAddedUsd: number; updatedRows: LlmCallRow[] } {
    const agents = opts.agents && opts.agents.length > 0 ? opts.agents : ["antigravity", "claude-code", "opencode"];
    const placeholders = agents.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT l.*
         FROM llm_calls l
         INNER JOIN sessions s ON s.id = l.session_id
         WHERE l.deduped = 0
           AND l.cost_total = 0
           AND s.agent IN (${placeholders})
         ORDER BY l.created_at_ms ASC`,
      )
      .all(...agents) as unknown as LlmCallRow[];

    let updated = 0;
    let totalAddedUsd = 0;
    const updatedRows: LlmCallRow[] = [];
    const dirtyDates = new Set<string>();
    const dirtySessions = new Set<string>();

    if (!opts.dryRun) {
      this.db.exec("BEGIN IMMEDIATE");
    }
    try {
      const stmt = opts.dryRun
        ? null
        : this.db.prepare(
            `UPDATE llm_calls
             SET cost_input = ?,
                 cost_output = ?,
                 cost_cache_read = ?,
                 cost_cache_write = ?,
                 cost_total = ?,
                 cost_from_provider = 0
             WHERE id = ? AND cost_total = 0`,
          );

      for (const row of rows) {
        const est = estimateFn(
          row.provider,
          row.model_id,
          {
            inputTokens: row.input_tokens,
            outputTokens: row.output_tokens,
            cacheReadTokens: row.cache_read_tokens,
            cacheWriteTokens: row.cache_write_tokens,
          },
          { createdAtMs: row.created_at_ms },
        );
        if (!est || est.costTotal <= 0) continue;

        if (stmt) {
          const info = stmt.run(
            est.costInput,
            est.costOutput,
            est.costCacheRead,
            est.costCacheWrite,
            est.costTotal,
            row.id,
          );
          if (info.changes > 0) {
            updated += 1;
            totalAddedUsd += est.costTotal;
            dirtyDates.add(row.local_date);
            dirtySessions.add(row.session_id);
            updatedRows.push({
              ...row,
              cost_input: est.costInput,
              cost_output: est.costOutput,
              cost_cache_read: est.costCacheRead,
              cost_cache_write: est.costCacheWrite,
              cost_total: est.costTotal,
              cost_from_provider: 0,
            });
          }
        } else {
          updated += 1;
          totalAddedUsd += est.costTotal;
        }
      }

      if (!opts.dryRun) {
        const now = Date.now();
        for (const d of dirtyDates) this.markDirty("day", d, now);
        for (const sid of dirtySessions) this.markDirty("session", sid, now);
        this.db.exec("COMMIT");
      }
    } catch (err) {
      if (!opts.dryRun) {
        this.db.exec("ROLLBACK");
      }
      throw err;
    }

    return { scanned: rows.length, updated, totalAddedUsd, updatedRows };
  }

  upsertAgentRun(row: AgentRunRow): void {
    this.db
      .prepare(
        `INSERT INTO agent_runs (
           id, machine_id, session_id, pid, status,
           started_at_ms, ended_at_ms, last_heartbeat_ms,
           ui_wait_ms, active_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           ended_at_ms = excluded.ended_at_ms,
           last_heartbeat_ms = MAX(agent_runs.last_heartbeat_ms, excluded.last_heartbeat_ms),
           ui_wait_ms = excluded.ui_wait_ms,
           active_ms = excluded.active_ms,
           updated_at_ms = MAX(agent_runs.updated_at_ms, excluded.updated_at_ms)`,
      )
      .run(
        row.id,
        row.machine_id,
        row.session_id,
        row.pid,
        row.status,
        row.started_at_ms,
        row.ended_at_ms,
        row.last_heartbeat_ms,
        row.ui_wait_ms,
        row.active_ms,
        row.updated_at_ms,
      );
  }

  updateRunHeartbeat(
    runId: string,
    heartbeatMs: number,
    uiWaitMs: number,
    activeMs: number,
    updatedAtMs: number,
  ): void {
    this.db
      .prepare(
        `UPDATE agent_runs
         SET last_heartbeat_ms = MAX(last_heartbeat_ms, ?),
             ui_wait_ms = ?,
             active_ms = ?,
             updated_at_ms = MAX(updated_at_ms, ?)
         WHERE id = ? AND status = 'running'`,
      )
      .run(heartbeatMs, uiWaitMs, activeMs, updatedAtMs, runId);
  }

  private writeRunDailySlices(
    runId: string,
    machineId: string,
    sessionId: string,
    slices: DailyRunSlice[],
    updatedAtMs: number,
  ): void {
    const oldRows = this.db
      .prepare("SELECT DISTINCT local_date FROM agent_run_daily_slices WHERE run_id = ?")
      .all(runId) as Array<{ local_date: string }>;
    const oldDates = new Set(oldRows.map((r) => r.local_date));
    const newDates = new Set(slices.map((s) => s.localDate));

    this.db.prepare("DELETE FROM agent_run_daily_slices WHERE run_id = ?").run(runId);
    const insert = this.db.prepare(
      `INSERT INTO agent_run_daily_slices (
         run_id, local_date, machine_id, session_id, active_ms, ui_wait_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const slice of slices) {
      insert.run(
        runId,
        slice.localDate,
        machineId,
        sessionId,
        slice.activeMs,
        slice.uiWaitMs,
        updatedAtMs,
      );
    }

    if (oldDates.size > 0 || newDates.size > 0) {
      for (const d of oldDates) {
        if (!newDates.has(d)) {
          this.markDirty("day", d, updatedAtMs, true);
        }
      }
      for (const d of newDates) {
        this.markDirty("day", d, updatedAtMs, false);
      }
      this.markDirty("session", sessionId, updatedAtMs);
    }
  }

  replaceRunDailySlices(
    runId: string,
    machineId: string,
    sessionId: string,
    slices: DailyRunSlice[],
    updatedAtMs: number,
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.writeRunDailySlices(runId, machineId, sessionId, slices, updatedAtMs);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  insertTelemetryEvent(row: TelemetryEventRow): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO telemetry_events (
           id, machine_id, session_id, local_date, event_type, metadata_json, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.machine_id,
        row.session_id,
        row.local_date,
        row.event_type,
        row.metadata_json,
        row.created_at_ms,
      );
  }

  getHookState<T>(key: string): T | null {
    const row = this.db
      .prepare("SELECT value_json FROM hook_state WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setHookState(key: string, value: unknown, updatedAtMs = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO hook_state (key, value_json, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(key, JSON.stringify(value), updatedAtMs);
  }

  deleteHookState(key: string): void {
    this.db.prepare("DELETE FROM hook_state WHERE key = ?").run(key);
  }

  getImporterCursor<T>(sourceKey: string): T | null {
    const row = this.db
      .prepare("SELECT cursor_json FROM importer_cursors WHERE source_key = ?")
      .get(sourceKey) as { cursor_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.cursor_json) as T;
    } catch {
      return null;
    }
  }

  setImporterCursor(sourceKey: string, value: unknown, updatedAtMs = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO importer_cursors (source_key, cursor_json, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(source_key) DO UPDATE SET
           cursor_json = excluded.cursor_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(sourceKey, JSON.stringify(value), updatedAtMs);
  }

  /**
   * Recover stale `'running'` runs on this machine whose owning PID is no longer alive.
   * Finalizes them at `last_heartbeat_ms` with `status = 'crashed'` and writes daily slices.
   */
  recoverCrashedRuns(
    machineId: string,
    nowMs = Date.now(),
    isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
  ): number {
    const running = this.db
      .prepare(
        `SELECT id, machine_id, session_id, pid, started_at_ms, last_heartbeat_ms, ui_wait_ms
         FROM agent_runs
         WHERE machine_id = ? AND status = 'running'`,
      )
      .all(machineId) as Array<{
      id: string;
      machine_id: string;
      session_id: string;
      pid: number | null;
      started_at_ms: number;
      last_heartbeat_ms: number;
      ui_wait_ms: number;
    }>;

    let recovered = 0;
    for (const run of running) {
      if (run.pid !== null && isPidAlive(run.pid)) {
        continue;
      }
      const endedAtMs = Math.max(run.started_at_ms, run.last_heartbeat_ms);
      const slices = splitRunAcrossMidnights(run.started_at_ms, endedAtMs, undefined, run.ui_wait_ms);
      const activeMs = slices.reduce((sum, s) => sum + s.activeMs, 0);
      const uiWaitMs = slices.reduce((sum, s) => sum + s.uiWaitMs, 0);

      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare(
            `UPDATE agent_runs
             SET status = 'crashed',
                 ended_at_ms = ?,
                 ui_wait_ms = ?,
                 active_ms = ?,
                 updated_at_ms = ?
             WHERE id = ? AND status = 'running'`,
          )
          .run(endedAtMs, uiWaitMs, activeMs, nowMs, run.id);

        this.writeRunDailySlices(run.id, run.machine_id, run.session_id, slices, nowMs);

        const sessInfo = this.db
          .prepare(
            `UPDATE sessions
             SET ended_at_ms = ?,
                 updated_at_ms = MAX(updated_at_ms, ?)
             WHERE id = ? AND ended_at_ms IS NULL`,
          )
          .run(endedAtMs, nowMs, run.session_id);
        if (sessInfo.changes > 0) {
          this.markDirty("session", run.session_id, nowMs);
        }

        this.db.exec("COMMIT");
        recovered += 1;
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    return recovered;
  }

  private buildSessionSummary(sessionId: string): SessionSummarySyncRow | null {
    const base = this.db
      .prepare(
        `SELECT id, machine_id, project_id, agent, mode, git_branch, session_name,
                is_subagent, parent_session_id, is_ephemeral,
                started_at_ms, ended_at_ms, updated_at_ms
         FROM sessions
         WHERE id = ?`,
      )
      .get(sessionId) as (SessionRow & { agent: string }) | undefined;
    if (!base) return null;

    const prompts = this.db
      .prepare("SELECT COUNT(*) AS cnt, MIN(local_date) AS min_d, MAX(local_date) AS max_d FROM prompts WHERE session_id = ?")
      .get(sessionId) as { cnt: number; min_d: string | null; max_d: string | null };

    const llm = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(cost_total), 0) AS cost_total,
                MIN(local_date) AS min_d,
                MAX(local_date) AS max_d
         FROM llm_calls
         WHERE session_id = ? AND deduped = 0`,
      )
      .get(sessionId) as {
      cnt: number;
      total_tokens: number;
      cost_total: number;
      min_d: string | null;
      max_d: string | null;
    };

    const slices = this.db
      .prepare(
        `SELECT COALESCE(SUM(active_ms), 0) AS active_ms,
                MIN(local_date) AS min_d,
                MAX(local_date) AS max_d
         FROM agent_run_daily_slices
         WHERE session_id = ?`,
      )
      .get(sessionId) as { active_ms: number; min_d: string | null; max_d: string | null };

    const mins = [prompts.min_d, llm.min_d, slices.min_d].filter((d): d is string => Boolean(d)).sort();
    const maxs = [prompts.max_d, llm.max_d, slices.max_d].filter((d): d is string => Boolean(d)).sort();

    return {
      ...base,
      prompts_count: prompts.cnt,
      llm_calls_count: llm.cnt,
      total_tokens: llm.total_tokens,
      cost_total: llm.cost_total,
      active_ms: slices.active_ms,
      first_local_date: mins[0] ?? null,
      last_local_date: maxs[maxs.length - 1] ?? null,
    };
  }

  private buildDayRollups(
    localDate: string,
    updatedAtMs: number,
    includeClearDays: boolean,
    knownMachineIds: string[],
  ): {
    clear_days: ClearDaySyncEntry[];
    session_days: SessionDaySyncRow[];
    daily_stats: DailyStatsSyncRow[];
    daily_model_stats: DailyModelStatsSyncRow[];
    daily_tool_stats: DailyToolStatsSyncRow[];
    rowCount: number;
  } {
    const dayMachineIds = new Set<string>();
    const dailyStatsMap = new Map<string, DailyStatsSyncRow>();

    const ensureDaily = (machineId: string, projectId: string, agent: string): DailyStatsSyncRow => {
      dayMachineIds.add(machineId);
      const key = `${machineId}\0${projectId}\0${agent}`;
      let row = dailyStatsMap.get(key);
      if (!row) {
        row = {
          local_date: localDate,
          machine_id: machineId,
          project_id: projectId,
          agent,
          prompts: 0,
          llm_calls: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 0,
          cost_total: 0,
          active_ms: 0,
          ui_wait_ms: 0,
          tool_calls: 0,
          tool_leaf_calls: 0,
          tool_errors: 0,
          last_event_ms: null,
          updated_at_ms: updatedAtMs,
        };
        dailyStatsMap.set(key, row);
      }
      return row;
    };

    const noteEventMs = (target: DailyStatsSyncRow, ts: number | null) => {
      if (ts !== null && (target.last_event_ms === null || ts > target.last_event_ms)) {
        target.last_event_ms = ts;
      }
    };

    const promptDaily = this.db
      .prepare(
        `SELECT pr.machine_id, s.project_id, s.agent, COUNT(*) AS cnt, MAX(pr.created_at_ms) AS max_ts
         FROM prompts pr
         JOIN sessions s ON s.id = pr.session_id
         WHERE pr.local_date = ?
         GROUP BY pr.machine_id, s.project_id, s.agent`,
      )
      .all(localDate) as Array<{ machine_id: string; project_id: string; agent: string; cnt: number; max_ts: number | null }>;
    for (const r of promptDaily) {
      const d = ensureDaily(r.machine_id, r.project_id, r.agent);
      d.prompts += r.cnt;
      noteEventMs(d, r.max_ts);
    }

    const sliceDaily = this.db
      .prepare(
        `SELECT sl.machine_id, s.project_id, s.agent,
                COALESCE(SUM(sl.active_ms), 0) AS active_ms,
                COALESCE(SUM(sl.ui_wait_ms), 0) AS ui_wait_ms,
                MAX(sl.updated_at_ms) AS max_ts
         FROM agent_run_daily_slices sl
         JOIN sessions s ON s.id = sl.session_id
         WHERE sl.local_date = ?
         GROUP BY sl.machine_id, s.project_id, s.agent`,
      )
      .all(localDate) as Array<{
      machine_id: string;
      project_id: string;
      agent: string;
      active_ms: number;
      ui_wait_ms: number;
      max_ts: number | null;
    }>;
    for (const r of sliceDaily) {
      const d = ensureDaily(r.machine_id, r.project_id, r.agent);
      d.active_ms += r.active_ms;
      d.ui_wait_ms += r.ui_wait_ms;
      noteEventMs(d, r.max_ts);
    }

    const sessionDayRows = this.db
      .prepare(
        `SELECT machine_id, session_id, project_id, agent, MAX(has_prompts) AS has_prompts
         FROM (
           SELECT pr.machine_id, pr.session_id, s.project_id, s.agent, 1 AS has_prompts
           FROM prompts pr
           JOIN sessions s ON s.id = pr.session_id
           WHERE pr.local_date = ?
           UNION ALL
           SELECT l.machine_id, l.session_id, s.project_id, s.agent, 0 AS has_prompts
           FROM llm_calls l
           JOIN sessions s ON s.id = l.session_id
           WHERE l.local_date = ? AND l.deduped = 0
           UNION ALL
           SELECT sl.machine_id, sl.session_id, s.project_id, s.agent, 0 AS has_prompts
           FROM agent_run_daily_slices sl
           JOIN sessions s ON s.id = sl.session_id
           WHERE sl.local_date = ?
         )
         GROUP BY session_id`,
      )
      .all(localDate, localDate, localDate) as Array<Omit<SessionDaySyncRow, "local_date">>;

    const session_days: SessionDaySyncRow[] = sessionDayRows.map((r) => {
      dayMachineIds.add(r.machine_id);
      return { local_date: localDate, ...r };
    });

    const modelRows = this.db
      .prepare(
        `SELECT l.machine_id, s.project_id, s.agent,
                l.provider, l.model_id,
                COALESCE(NULLIF(l.thinking_level, ''), 'default') AS thinking_level,
                COUNT(*) AS calls,
                COALESCE(SUM(l.input_tokens), 0) AS input_tokens,
                COALESCE(SUM(l.output_tokens), 0) AS output_tokens,
                COALESCE(SUM(l.cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(l.cache_write_tokens), 0) AS cache_write_tokens,
                COALESCE(SUM(l.reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(l.total_tokens), 0) AS total_tokens,
                COALESCE(SUM(l.cost_total), 0) AS cost_total,
                MAX(l.created_at_ms) AS max_ts
         FROM llm_calls l
         JOIN sessions s ON s.id = l.session_id
         WHERE l.local_date = ? AND l.deduped = 0
         GROUP BY l.machine_id, s.project_id, s.agent, l.provider, l.model_id, COALESCE(NULLIF(l.thinking_level, ''), 'default')`,
      )
      .all(localDate) as Array<Omit<DailyModelStatsSyncRow, "local_date" | "updated_at_ms"> & { max_ts: number | null }>;

    const daily_model_stats: DailyModelStatsSyncRow[] = modelRows.map(({ max_ts, ...r }) => {
      const d = ensureDaily(r.machine_id, r.project_id, r.agent);
      d.llm_calls += r.calls;
      d.input_tokens += r.input_tokens;
      d.output_tokens += r.output_tokens;
      d.cache_read_tokens += r.cache_read_tokens;
      d.cache_write_tokens += r.cache_write_tokens;
      d.reasoning_tokens += r.reasoning_tokens;
      d.total_tokens += r.total_tokens;
      d.cost_total += r.cost_total;
      noteEventMs(d, max_ts);
      return {
        local_date: localDate,
        ...r,
        updated_at_ms: updatedAtMs,
      };
    });

    const toolRows = this.db
      .prepare(
        `SELECT t.machine_id, s.project_id, s.agent, t.tool_name,
                COUNT(*) AS total_calls,
                COALESCE(SUM(CASE
                  WHEN NOT EXISTS (
                    SELECT 1 FROM tool_calls c
                    WHERE c.session_id = t.session_id
                      AND c.parent_tool_call_id = t.tool_call_id
                  ) THEN 1 ELSE 0
                END), 0) AS leaf_calls,
                COALESCE(SUM(CASE WHEN t.parent_tool_call_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS nested_calls,
                COALESCE(SUM(t.is_error), 0) AS errors,
                COALESCE(SUM(t.blocked), 0) AS blocked,
                COALESCE(SUM(t.duration_ms), 0) AS duration_ms_sum,
                COUNT(t.duration_ms) AS duration_count,
                MAX(t.created_at_ms) AS max_ts
         FROM tool_calls t
         JOIN sessions s ON s.id = t.session_id
         WHERE t.local_date = ?
         GROUP BY t.machine_id, s.project_id, s.agent, t.tool_name`,
      )
      .all(localDate) as Array<Omit<DailyToolStatsSyncRow, "local_date" | "updated_at_ms"> & { max_ts: number | null }>;

    const daily_tool_stats: DailyToolStatsSyncRow[] = toolRows.map(({ max_ts, ...r }) => {
      const d = ensureDaily(r.machine_id, r.project_id, r.agent);
      d.tool_calls += r.total_calls;
      d.tool_leaf_calls += r.leaf_calls;
      d.tool_errors += r.errors;
      noteEventMs(d, max_ts);
      return {
        local_date: localDate,
        ...r,
        updated_at_ms: updatedAtMs,
      };
    });

    const clear_days: ClearDaySyncEntry[] = [];
    if (includeClearDays) {
      for (const m of knownMachineIds) dayMachineIds.add(m);
      for (const machine_id of dayMachineIds) {
        clear_days.push({ machine_id, local_date: localDate });
      }
    }

    const daily_stats = Array.from(dailyStatsMap.values());
    const rowCount =
      session_days.length + daily_stats.length + daily_model_stats.length + daily_tool_stats.length;

    return {
      clear_days,
      session_days,
      daily_stats,
      daily_model_stats,
      daily_tool_stats,
      rowCount,
    };
  }

  /**
   * Drains dirty parent entities (`projects`, then `sessions`) fully before emitting
   * dirty `day` rollup buckets so D1 foreign key constraints never fail.
   */
  getPendingSyncBatch(limitPerStage = 200): PendingSyncBatch {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limitPerStage)));
    const payload: PendingSyncBatch["payload"] = {
      version: 2,
      projects: [],
      sessions: [],
      clear_days: [],
      session_days: [],
      daily_stats: [],
      daily_model_stats: [],
      daily_tool_stats: [],
    };
    const acked: DirtyAckItem[] = [];

    const selectDirty = this.db.prepare(
      `SELECT entity_key, dirty_ver, dirty_at_ms, replace_flag
       FROM sync_dirty
       WHERE kind = ?
       ORDER BY dirty_at_ms ASC, entity_key ASC
       LIMIT ?`,
    );

    const dirtyProjects = selectDirty.all("project", safeLimit + 1) as unknown as DirtyRow[];

    const hasMoreProjects = dirtyProjects.length > safeLimit;
    const projectSlice = hasMoreProjects ? dirtyProjects.slice(0, safeLimit) : dirtyProjects;
    const selectProject = this.db.prepare(
      `SELECT id, machine_id, name, root_path, repo_remote, created_at_ms, updated_at_ms
       FROM projects WHERE id = ?`,
    );
    for (const dp of projectSlice) {
      const row = selectProject.get(dp.entity_key) as ProjectRow | undefined;
      if (row) payload.projects.push(row);
      acked.push({ kind: "project", entityKey: dp.entity_key, dirtyVer: dp.dirty_ver });
    }
    if (hasMoreProjects) {
      return { payload, acked, totalRows: payload.projects.length };
    }

    const dirtySessions = selectDirty.all("session", safeLimit + 1) as unknown as DirtyRow[];

    const hasMoreSessions = dirtySessions.length > safeLimit;
    const sessionSlice = hasMoreSessions ? dirtySessions.slice(0, safeLimit) : dirtySessions;
    for (const ds of sessionSlice) {
      const row = this.buildSessionSummary(ds.entity_key);
      if (row) payload.sessions.push(row);
      acked.push({ kind: "session", entityKey: ds.entity_key, dirtyVer: ds.dirty_ver });
    }
    if (hasMoreSessions) {
      return { payload, acked, totalRows: payload.projects.length + payload.sessions.length };
    }

    const dayLimit = Math.max(1, Math.min(safeLimit, 10));
    const dirtyDays = selectDirty.all("day", dayLimit) as unknown as DirtyRow[];

    if (dirtyDays.length > 0) {
      const knownMachines = (
        this.db
          .prepare("SELECT DISTINCT machine_id FROM projects UNION SELECT DISTINCT machine_id FROM sessions")
          .all() as Array<{ machine_id: string }>
      ).map((r) => r.machine_id);

      let runningRows = payload.projects.length + payload.sessions.length;
      let daysEmitted = 0;

      for (const dd of dirtyDays) {
        const built = this.buildDayRollups(
          dd.entity_key,
          dd.dirty_at_ms,
          dd.replace_flag === 1,
          knownMachines,
        );
        if (daysEmitted > 0 && runningRows + built.rowCount > MAX_DAY_BATCH_ROWS) {
          break;
        }
        payload.clear_days.push(...built.clear_days);
        payload.session_days.push(...built.session_days);
        payload.daily_stats.push(...built.daily_stats);
        payload.daily_model_stats.push(...built.daily_model_stats);
        payload.daily_tool_stats.push(...built.daily_tool_stats);
        acked.push({ kind: "day", entityKey: dd.entity_key, dirtyVer: dd.dirty_ver });
        runningRows += built.rowCount;
        daysEmitted += 1;
      }
    }

    const totalRows =
      payload.projects.length +
      payload.sessions.length +
      payload.session_days.length +
      payload.daily_stats.length +
      payload.daily_model_stats.length +
      payload.daily_tool_stats.length;

    return { payload, acked, totalRows };
  }

  countPendingSyncRows(): SyncPendingCounts {
    const counts: SyncPendingCounts = { projects: 0, sessions: 0, days: 0 };
    const rows = this.db
      .prepare("SELECT kind, COUNT(*) AS cnt FROM sync_dirty GROUP BY kind")
      .all() as Array<{ kind: SyncDirtyKind; cnt: number }>;
    for (const r of rows) {
      if (r.kind === "project") counts.projects = r.cnt;
      else if (r.kind === "session") counts.sessions = r.cnt;
      else if (r.kind === "day") counts.days = r.cnt;
    }
    return counts;
  }

  clearSyncedDirty(acked: DirtyAckItem[], syncedAtMs: number): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const del = this.db.prepare(
        "DELETE FROM sync_dirty WHERE kind = ? AND entity_key = ? AND dirty_ver <= ?",
      );
      for (const item of acked) {
        del.run(item.kind, item.entityKey, item.dirtyVer);
      }
      this.db
        .prepare(
          `UPDATE sync_runtime
           SET last_synced_at_ms = ?,
               last_error = NULL,
               consecutive_failures = 0,
               next_retry_at_ms = 0
           WHERE id = 1`,
        )
        .run(syncedAtMs);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getSyncRuntime(): SyncRuntimeState {
    const row = this.db
      .prepare(
        `SELECT last_synced_at_ms, last_error, consecutive_failures, next_retry_at_ms
         FROM sync_runtime
         WHERE id = 1`,
      )
      .get() as SyncRuntimeState | undefined;
    return (
      row ?? {
        last_synced_at_ms: null,
        last_error: null,
        consecutive_failures: 0,
        next_retry_at_ms: 0,
      }
    );
  }

  recordSyncError(errorMessage: string, nowMs = Date.now(), retryAfterMs?: number): void {
    const cur = this.getSyncRuntime();
    const failures = cur.consecutive_failures + 1;
    const computedBackoff =
      retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.round(retryAfterMs)
        : Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.min(10, failures - 1)));
    this.db
      .prepare(
        `UPDATE sync_runtime
         SET last_error = ?,
             consecutive_failures = ?,
             next_retry_at_ms = ?
         WHERE id = 1`,
      )
      .run(errorMessage.slice(0, 500), failures, nowMs + computedBackoff);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
