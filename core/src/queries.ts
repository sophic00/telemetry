import type { TelemetryConfig } from "./config.ts";
import { SYNC_TABLES, type SyncStateRow, type SyncTableName, type TelemetryDb } from "./db.ts";
import { getDateRange } from "./time.ts";

export interface PeriodSummary {
  label: string;
  startDate: string;
  endDate: string;
  prompts: number;
  sessions: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costTotal: number;
  activeMs: number;
  uiWaitMs: number;
  toolCalls: number;
  toolLeafCalls: number;
  toolErrors: number;
}

export interface ProjectSummaryRow {
  name: string;
  sessions: number;
  prompts: number;
  totalTokens: number;
  costTotal: number;
  activeMs: number;
}

export interface AgentSummaryRow {
  agent: string;
  sessions: number;
  prompts: number;
  totalTokens: number;
  costTotal: number;
  activeMs: number;
  toolCalls: number;
}

export interface ModelSummaryRow {
  provider: string;
  modelId: string;
  thinkingLevels: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costTotal: number;
}

export interface ToolSummaryRow {
  toolName: string;
  totalCalls: number;
  leafCalls: number;
  nestedCalls: number;
  errors: number;
  blocked: number;
  avgDurationMs: number | null;
}

export interface TelemetryStatus {
  enabled: boolean;
  dbPath: string;
  machineId: string;
  counts: {
    projects: number;
    sessions: number;
    prompts: number;
    llmCalls: number;
    toolCalls: number;
    runs: number;
    runningRuns: number;
    crashedRuns: number;
  };
  sync: {
    enabled: boolean;
    url: string;
    configured: boolean;
    pendingTotal: number;
    pendingByTable: Record<SyncTableName, number>;
    lastSyncedAtMs: number | null;
    lastError: string | null;
    states: SyncStateRow[];
  };
}

export function getPeriodSummary(
  db: TelemetryDb,
  period: "today" | "week" | "month",
  nowMs = Date.now(),
): PeriodSummary {
  const range = getDateRange(period, nowMs);

  const promptRow = db.db
    .prepare(
      `SELECT COUNT(*) AS prompts, COUNT(DISTINCT session_id) AS sessions
       FROM prompts
       WHERE local_date >= ? AND local_date <= ?`,
    )
    .get(range.startDate, range.endDate) as { prompts: number; sessions: number };

  const llmRow = db.db
    .prepare(
      `SELECT
         COUNT(*) AS llmCalls,
         COALESCE(SUM(input_tokens), 0) AS inputTokens,
         COALESCE(SUM(output_tokens), 0) AS outputTokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
         COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens,
         COALESCE(SUM(reasoning_tokens), 0) AS reasoningTokens,
         COALESCE(SUM(total_tokens), 0) AS totalTokens,
         COALESCE(SUM(cost_total), 0) AS costTotal
       FROM llm_calls
       WHERE deduped = 0 AND local_date >= ? AND local_date <= ?`,
    )
    .get(range.startDate, range.endDate) as {
    llmCalls: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    costTotal: number;
  };

  const runRow = db.db
    .prepare(
      `SELECT
         COALESCE(SUM(active_ms), 0) AS activeMs,
         COALESCE(SUM(ui_wait_ms), 0) AS uiWaitMs
       FROM agent_run_daily_slices
       WHERE local_date >= ? AND local_date <= ?`,
    )
    .get(range.startDate, range.endDate) as { activeMs: number; uiWaitMs: number };

  const toolRow = db.db
    .prepare(
      `SELECT
         COUNT(*) AS toolCalls,
         COALESCE(SUM(CASE
           WHEN NOT EXISTS (
             SELECT 1 FROM tool_calls c
             WHERE c.session_id = tool_calls.session_id
               AND c.parent_tool_call_id = tool_calls.tool_call_id
           ) THEN 1 ELSE 0
         END), 0) AS toolLeafCalls,
         COALESCE(SUM(is_error), 0) AS toolErrors
       FROM tool_calls
       WHERE local_date >= ? AND local_date <= ?`,
    )
    .get(range.startDate, range.endDate) as {
    toolCalls: number;
    toolLeafCalls: number;
    toolErrors: number;
  };

  return {
    label: range.label,
    startDate: range.startDate,
    endDate: range.endDate,
    prompts: promptRow.prompts,
    sessions: promptRow.sessions,
    llmCalls: llmRow.llmCalls,
    inputTokens: llmRow.inputTokens,
    outputTokens: llmRow.outputTokens,
    cacheReadTokens: llmRow.cacheReadTokens,
    cacheWriteTokens: llmRow.cacheWriteTokens,
    reasoningTokens: llmRow.reasoningTokens,
    totalTokens: llmRow.totalTokens,
    costTotal: llmRow.costTotal,
    activeMs: runRow.activeMs,
    uiWaitMs: runRow.uiWaitMs,
    toolCalls: toolRow.toolCalls,
    toolLeafCalls: toolRow.toolLeafCalls,
    toolErrors: toolRow.toolErrors,
  };
}

export function getAgentsBreakdown(db: TelemetryDb): AgentSummaryRow[] {
  return db.db
    .prepare(
      `SELECT
         s.agent AS agent,
         COUNT(DISTINCT s.id) AS sessions,
         COALESCE((
           SELECT COUNT(*) FROM prompts pr
           JOIN sessions s2 ON s2.id = pr.session_id
           WHERE s2.agent = s.agent
         ), 0) AS prompts,
         COALESCE((
           SELECT SUM(l.total_tokens) FROM llm_calls l
           JOIN sessions s2 ON s2.id = l.session_id
           WHERE s2.agent = s.agent AND l.deduped = 0
         ), 0) AS totalTokens,
         COALESCE((
           SELECT SUM(l.cost_total) FROM llm_calls l
           JOIN sessions s2 ON s2.id = l.session_id
           WHERE s2.agent = s.agent AND l.deduped = 0
         ), 0) AS costTotal,
         COALESCE((
           SELECT SUM(sl.active_ms) FROM agent_run_daily_slices sl
           JOIN sessions s2 ON s2.id = sl.session_id
           WHERE s2.agent = s.agent
         ), 0) AS activeMs,
         COALESCE((
           SELECT COUNT(*) FROM tool_calls t
           JOIN sessions s2 ON s2.id = t.session_id
           WHERE s2.agent = s.agent
         ), 0) AS toolCalls
       FROM sessions s
       GROUP BY s.agent
       ORDER BY costTotal DESC, activeMs DESC, s.agent ASC`,
    )
    .all() as unknown as AgentSummaryRow[];
}

export function getProjectsBreakdown(db: TelemetryDb): ProjectSummaryRow[] {
  return db.db
    .prepare(
      `SELECT
         p.name AS name,
         COUNT(DISTINCT s.id) AS sessions,
         COALESCE((
           SELECT COUNT(*) FROM prompts pr
           JOIN sessions s2 ON s2.id = pr.session_id
           JOIN projects p2 ON p2.id = s2.project_id
           WHERE p2.name = p.name
         ), 0) AS prompts,
         COALESCE((
           SELECT SUM(l.total_tokens) FROM llm_calls l
           JOIN sessions s2 ON s2.id = l.session_id
           JOIN projects p2 ON p2.id = s2.project_id
           WHERE p2.name = p.name AND l.deduped = 0
         ), 0) AS totalTokens,
         COALESCE((
           SELECT SUM(l.cost_total) FROM llm_calls l
           JOIN sessions s2 ON s2.id = l.session_id
           JOIN projects p2 ON p2.id = s2.project_id
           WHERE p2.name = p.name AND l.deduped = 0
         ), 0) AS costTotal,
         COALESCE((
           SELECT SUM(sl.active_ms) FROM agent_run_daily_slices sl
           JOIN sessions s2 ON s2.id = sl.session_id
           JOIN projects p2 ON p2.id = s2.project_id
           WHERE p2.name = p.name
         ), 0) AS activeMs
       FROM projects p
       LEFT JOIN sessions s ON s.project_id = p.id
       GROUP BY p.name
       ORDER BY costTotal DESC, activeMs DESC, name ASC`,
    )
    .all() as unknown as ProjectSummaryRow[];
}

export function getModelsBreakdown(db: TelemetryDb): ModelSummaryRow[] {
  return db.db
    .prepare(
      `SELECT
         provider,
         model_id AS modelId,
         COALESCE(GROUP_CONCAT(DISTINCT COALESCE(thinking_level, 'default')), 'default') AS thinkingLevels,
         COUNT(*) AS calls,
         COALESCE(SUM(input_tokens), 0) AS inputTokens,
         COALESCE(SUM(output_tokens), 0) AS outputTokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
         COALESCE(SUM(reasoning_tokens), 0) AS reasoningTokens,
         COALESCE(SUM(total_tokens), 0) AS totalTokens,
         COALESCE(SUM(cost_total), 0) AS costTotal
       FROM llm_calls
       WHERE deduped = 0
       GROUP BY provider, model_id
       ORDER BY costTotal DESC, totalTokens DESC`,
    )
    .all() as unknown as ModelSummaryRow[];
}

export function getToolsBreakdown(db: TelemetryDb): {
  rows: ToolSummaryRow[];
  totals: { totalCalls: number; leafCalls: number; nestedCalls: number; errors: number; blocked: number };
} {
  const rows = db.db
    .prepare(
      `SELECT
         t.tool_name AS toolName,
         COUNT(*) AS totalCalls,
         SUM(CASE
           WHEN NOT EXISTS (
             SELECT 1 FROM tool_calls c
             WHERE c.session_id = t.session_id
               AND c.parent_tool_call_id = t.tool_call_id
           ) THEN 1 ELSE 0
         END) AS leafCalls,
         SUM(CASE WHEN t.parent_tool_call_id IS NOT NULL THEN 1 ELSE 0 END) AS nestedCalls,
         COALESCE(SUM(t.is_error), 0) AS errors,
         COALESCE(SUM(t.blocked), 0) AS blocked,
         AVG(t.duration_ms) AS avgDurationMs
       FROM tool_calls t
       GROUP BY t.tool_name
       ORDER BY totalCalls DESC, toolName ASC`,
    )
    .all() as unknown as ToolSummaryRow[];

  const totals = rows.reduce(
    (acc, r) => {
      acc.totalCalls += r.totalCalls;
      acc.leafCalls += r.leafCalls;
      acc.nestedCalls += r.nestedCalls;
      acc.errors += r.errors;
      acc.blocked += r.blocked;
      return acc;
    },
    { totalCalls: 0, leafCalls: 0, nestedCalls: 0, errors: 0, blocked: 0 },
  );

  return { rows, totals };
}

export function getStatus(db: TelemetryDb, cfg: TelemetryConfig): TelemetryStatus {
  const count = (sql: string): number => (db.db.prepare(sql).get() as { cnt: number }).cnt;

  const pendingByTable = db.countPendingSyncRows();
  const pendingTotal = SYNC_TABLES.reduce((sum, name) => sum + pendingByTable[name], 0);
  const states = db.getSyncStates();
  let lastSyncedAtMs: number | null = null;
  let lastError: string | null = null;

  for (const st of states) {
    if (st.last_synced_at_ms !== null && (lastSyncedAtMs === null || st.last_synced_at_ms > lastSyncedAtMs)) {
      lastSyncedAtMs = st.last_synced_at_ms;
    }
    if (!lastError && st.last_error) {
      lastError = st.last_error;
    }
  }

  return {
    enabled: cfg.enabled,
    dbPath: cfg.dbPath,
    machineId: cfg.machineId,
    counts: {
      projects: count("SELECT COUNT(*) AS cnt FROM projects"),
      sessions: count("SELECT COUNT(*) AS cnt FROM sessions"),
      prompts: count("SELECT COUNT(*) AS cnt FROM prompts"),
      llmCalls: count("SELECT COUNT(*) AS cnt FROM llm_calls WHERE deduped = 0"),
      toolCalls: count("SELECT COUNT(*) AS cnt FROM tool_calls"),
      runs: count("SELECT COUNT(*) AS cnt FROM agent_runs"),
      runningRuns: count("SELECT COUNT(*) AS cnt FROM agent_runs WHERE status = 'running'"),
      crashedRuns: count("SELECT COUNT(*) AS cnt FROM agent_runs WHERE status = 'crashed'"),
    },
    sync: {
      enabled: cfg.syncEnabled,
      url: cfg.syncUrl,
      configured: cfg.syncEnabled && Boolean(cfg.syncUrl) && Boolean(cfg.syncToken),
      pendingTotal,
      pendingByTable,
      lastSyncedAtMs,
      lastError,
      states,
    },
  };
}
