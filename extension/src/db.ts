import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LOCAL_ONLY_SCHEMA_SQL, SCHEMA_VERSION, SHARED_SCHEMA_SQL } from "./schema.ts";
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

export const SYNC_TABLES = [
  "projects",
  "sessions",
  "agent_runs",
  "agent_run_daily_slices",
  "prompts",
  "llm_calls",
  "tool_calls",
  "telemetry_events",
] as const;

export type SyncTableName = (typeof SYNC_TABLES)[number];

const SYNC_TABLE_CURSORS: Record<SyncTableName, { tsCol: string; idExpr: string }> = {
  projects: { tsCol: "updated_at_ms", idExpr: "id" },
  sessions: { tsCol: "updated_at_ms", idExpr: "id" },
  agent_runs: { tsCol: "updated_at_ms", idExpr: "id" },
  agent_run_daily_slices: { tsCol: "updated_at_ms", idExpr: "(run_id || ':' || local_date)" },
  prompts: { tsCol: "created_at_ms", idExpr: "id" },
  llm_calls: { tsCol: "created_at_ms", idExpr: "id" },
  tool_calls: { tsCol: "created_at_ms", idExpr: "id" },
  telemetry_events: { tsCol: "created_at_ms", idExpr: "id" },
};

export interface SyncCursor {
  cursorMs: number;
  cursorId: string;
}

export interface PendingSyncBatch {
  payload: {
    projects: ProjectRow[];
    sessions: SessionRow[];
    agent_runs: AgentRunRow[];
    agent_run_daily_slices: AgentRunDailySliceRow[];
    prompts: PromptRow[];
    llm_calls: LlmCallRow[];
    tool_calls: ToolCallRow[];
    telemetry_events: TelemetryEventRow[];
  };
  cursors: Partial<Record<SyncTableName, SyncCursor>>;
  totalRows: number;
}

export interface SyncStateRow {
  table_name: string;
  cursor_ms: number;
  cursor_id: string;
  last_synced_at_ms: number | null;
  last_error: string | null;
}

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
    const existing = this.db
      .prepare("SELECT version FROM schema_migrations WHERE version = ?")
      .get(SCHEMA_VERSION) as { version: number } | undefined;

    if (!existing) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(SHARED_SCHEMA_SQL);
        this.db
          .prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at_ms) VALUES (?, ?)")
          .run(SCHEMA_VERSION, Date.now());
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }

    const insertSyncState = this.db.prepare(
      "INSERT OR IGNORE INTO sync_state (table_name, cursor_ms, cursor_id) VALUES (?, 0, '')",
    );
    for (const table of SYNC_TABLES) {
      insertSyncState.run(table);
    }
  }

  upsertProject(row: ProjectRow): void {
    this.db
      .prepare(
        `INSERT INTO projects (id, machine_id, name, root_path, repo_remote, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           root_path = excluded.root_path,
           repo_remote = COALESCE(excluded.repo_remote, projects.repo_remote),
           updated_at_ms = MAX(projects.updated_at_ms, excluded.updated_at_ms)`,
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
  }

  upsertSession(row: SessionRow): void {
    this.db
      .prepare(
        `INSERT INTO sessions (
           id, machine_id, project_id, mode, git_branch, session_name,
           is_subagent, parent_session_id, is_ephemeral,
           started_at_ms, ended_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           project_id = excluded.project_id,
           mode = excluded.mode,
           git_branch = COALESCE(excluded.git_branch, sessions.git_branch),
           session_name = COALESCE(excluded.session_name, sessions.session_name),
           is_subagent = MAX(sessions.is_subagent, excluded.is_subagent),
           parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
           is_ephemeral = excluded.is_ephemeral,
           ended_at_ms = COALESCE(excluded.ended_at_ms, sessions.ended_at_ms),
           updated_at_ms = MAX(sessions.updated_at_ms, excluded.updated_at_ms)`,
      )
      .run(
        row.id,
        row.machine_id,
        row.project_id,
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
  }

  updateSessionName(sessionId: string, sessionName: string | null, updatedAtMs: number): void {
    this.db
      .prepare("UPDATE sessions SET session_name = ?, updated_at_ms = ? WHERE id = ?")
      .run(sessionName, updatedAtMs, sessionId);
  }

  endSession(sessionId: string, endedAtMs: number): void {
    this.db
      .prepare(
        "UPDATE sessions SET ended_at_ms = COALESCE(ended_at_ms, ?), updated_at_ms = MAX(updated_at_ms, ?) WHERE id = ?",
      )
      .run(endedAtMs, endedAtMs, sessionId);
  }

  insertPrompt(row: PromptRow): void {
    this.db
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
  }

  insertLlmCall(row: LlmCallRow): void {
    this.db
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
    this.db
      .prepare(
        `UPDATE llm_calls
         SET deduped = 1
         WHERE session_id = ?
           AND source = 'usage_entry:subagent'
           AND deduped = 0`,
      )
      .run(parentSessionId);
  }

  insertToolCall(row: ToolCallRow): void {
    this.db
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

        this.db
          .prepare(
            `UPDATE sessions
             SET ended_at_ms = COALESCE(ended_at_ms, ?),
                 updated_at_ms = MAX(updated_at_ms, ?)
             WHERE id = ?`,
          )
          .run(endedAtMs, nowMs, run.session_id);

        this.db.exec("COMMIT");
        recovered += 1;
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    return recovered;
  }

  getSyncStates(): SyncStateRow[] {
    return this.db
      .prepare("SELECT table_name, cursor_ms, cursor_id, last_synced_at_ms, last_error FROM sync_state ORDER BY table_name")
      .all() as unknown as SyncStateRow[];
  }

  private getCursor(tableName: SyncTableName): SyncCursor {
    const row = this.db
      .prepare("SELECT cursor_ms, cursor_id FROM sync_state WHERE table_name = ?")
      .get(tableName) as { cursor_ms: number; cursor_id: string } | undefined;
    return {
      cursorMs: row?.cursor_ms ?? 0,
      cursorId: row?.cursor_id ?? "",
    };
  }

  getPendingSyncBatch(limitPerTable: number): PendingSyncBatch {
    const cursors: Partial<Record<SyncTableName, SyncCursor>> = {};

    const readCursorRows = <T>(tableName: SyncTableName): T[] => {
      const { tsCol, idExpr } = SYNC_TABLE_CURSORS[tableName];
      const c = this.getCursor(tableName);
      const rows = this.db
        .prepare(
          `SELECT *, ${tsCol} AS _cursor_ms, ${idExpr} AS _cursor_id FROM ${tableName}
           WHERE (${tsCol} > ?) OR (${tsCol} = ? AND ${idExpr} > ?)
           ORDER BY ${tsCol} ASC, ${idExpr} ASC
           LIMIT ?`,
        )
        .all(c.cursorMs, c.cursorMs, c.cursorId, limitPerTable) as Array<T & { _cursor_ms: number; _cursor_id: string }>;

      if (rows.length === 0) return [];
      const last = rows[rows.length - 1];
      cursors[tableName] = { cursorMs: last._cursor_ms, cursorId: last._cursor_id };
      return rows.map(({ _cursor_ms: _m, _cursor_id: _i, ...rest }) => rest as T);
    };

    const payload = {
      projects: readCursorRows<ProjectRow>("projects"),
      sessions: readCursorRows<SessionRow>("sessions"),
      agent_runs: readCursorRows<AgentRunRow>("agent_runs"),
      agent_run_daily_slices: readCursorRows<AgentRunDailySliceRow>("agent_run_daily_slices"),
      prompts: readCursorRows<PromptRow>("prompts"),
      llm_calls: readCursorRows<LlmCallRow>("llm_calls"),
      tool_calls: readCursorRows<ToolCallRow>("tool_calls"),
      telemetry_events: readCursorRows<TelemetryEventRow>("telemetry_events"),
    };

    const totalRows =
      payload.projects.length +
      payload.sessions.length +
      payload.agent_runs.length +
      payload.agent_run_daily_slices.length +
      payload.prompts.length +
      payload.llm_calls.length +
      payload.tool_calls.length +
      payload.telemetry_events.length;

    return { payload, cursors, totalRows };
  }

  countPendingSyncRows(): Record<SyncTableName, number> {
    const counts = {} as Record<SyncTableName, number>;
    for (const tableName of SYNC_TABLES) {
      const { tsCol, idExpr } = SYNC_TABLE_CURSORS[tableName];
      const c = this.getCursor(tableName);
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM ${tableName}
           WHERE (${tsCol} > ?) OR (${tsCol} = ? AND ${idExpr} > ?)`,
        )
        .get(c.cursorMs, c.cursorMs, c.cursorId) as { cnt: number };
      counts[tableName] = row.cnt;
    }
    return counts;
  }

  advanceSyncCursors(cursors: Partial<Record<SyncTableName, SyncCursor>>, syncedAtMs: number): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = this.db.prepare(
        `UPDATE sync_state
         SET cursor_ms = ?, cursor_id = ?, last_synced_at_ms = ?, last_error = NULL
         WHERE table_name = ?`,
      );
      for (const [table, cursor] of Object.entries(cursors) as Array<[SyncTableName, SyncCursor]>) {
        stmt.run(cursor.cursorMs, cursor.cursorId, syncedAtMs, table);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  recordSyncError(errorMessage: string): void {
    this.db.prepare("UPDATE sync_state SET last_error = ?").run(errorMessage.slice(0, 500));
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
