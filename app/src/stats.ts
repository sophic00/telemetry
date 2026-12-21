export type StatsRange = "today" | "7d" | "30d" | "all";

export interface StatsFilter {
  range: StatsRange;
  startDate: string | null;
  endDate: string | null;
  project: string | null;
  agent: string | null;
}

function toUtcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDays(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return toUtcDate(dt.getTime());
}

function enumerateDates(startDate: string, endDate: string): string[] {
  const out: string[] = [];
  let cursor = startDate;
  while (cursor <= endDate && out.length < 400) {
    out.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return out;
}

export function parseStatsFilter(url: URL, nowMs = Date.now()): StatsFilter {
  const rawRange = (url.searchParams.get("range") ?? "30d").toLowerCase();
  const range: StatsRange =
    rawRange === "today" || rawRange === "7d" || rawRange === "30d" || rawRange === "all"
      ? rawRange
      : "30d";

  const rawEnd = url.searchParams.get("endDate");
  const endDate = rawEnd && /^\d{4}-\d{2}-\d{2}$/.test(rawEnd) ? rawEnd : toUtcDate(nowMs);

  let startDate: string | null = null;
  if (range === "today") startDate = endDate;
  else if (range === "7d") startDate = addDays(endDate, -6);
  else if (range === "30d") startDate = addDays(endDate, -29);

  const rawProject = url.searchParams.get("project")?.trim() || null;
  const rawAgent = url.searchParams.get("agent")?.trim() || null;

  return {
    range,
    startDate,
    endDate: range === "all" ? null : endDate,
    project: rawProject === "all" ? null : rawProject,
    agent: rawAgent === "all" ? null : rawAgent,
  };
}

function buildWhere(
  filter: StatsFilter,
  dateExpr: string,
): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filter.startDate && filter.endDate) {
    clauses.push(`${dateExpr} >= ? AND ${dateExpr} <= ?`);
    params.push(filter.startDate, filter.endDate);
  }
  if (filter.project) {
    clauses.push("p.name = ?");
    params.push(filter.project);
  }
  if (filter.agent) {
    clauses.push("s.agent = ?");
    params.push(filter.agent);
  }
  return {
    sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

export async function getSummary(db: D1Database, filter: StatsFilter) {
  const promptWhere = buildWhere(filter, "pr.local_date");
  const llmWhere = buildWhere(filter, "l.local_date");
  const sliceWhere = buildWhere(filter, "sl.local_date");
  const toolWhere = buildWhere(filter, "t.local_date");

  const llmAndPrefix = llmWhere.sql ? `${llmWhere.sql} AND l.deduped = 0` : "WHERE l.deduped = 0";

  const [promptStats, llmStats, sliceStats, toolStats, lastSyncRow, dailyPrompts, dailyLlm, dailySlices, dailyTools, projectList, agentList] =
    await Promise.all([
      db
        .prepare(
          `SELECT COUNT(*) AS prompts, COUNT(DISTINCT pr.session_id) AS sessions
           FROM prompts pr
           JOIN sessions s ON s.id = pr.session_id
           JOIN projects p ON p.id = s.project_id
           ${promptWhere.sql}`,
        )
        .bind(...promptWhere.params)
        .first<{ prompts: number; sessions: number }>(),
      db
        .prepare(
          `SELECT
             COUNT(*) AS llmCalls,
             COALESCE(SUM(l.input_tokens), 0) AS inputTokens,
             COALESCE(SUM(l.output_tokens), 0) AS outputTokens,
             COALESCE(SUM(l.cache_read_tokens), 0) AS cacheReadTokens,
             COALESCE(SUM(l.cache_write_tokens), 0) AS cacheWriteTokens,
             COALESCE(SUM(l.reasoning_tokens), 0) AS reasoningTokens,
             COALESCE(SUM(l.total_tokens), 0) AS totalTokens,
             COALESCE(SUM(l.cost_total), 0) AS costTotal
           FROM llm_calls l
           JOIN sessions s ON s.id = l.session_id
           JOIN projects p ON p.id = s.project_id
           ${llmAndPrefix}`,
        )
        .bind(...llmWhere.params)
        .first<{
          llmCalls: number;
          inputTokens: number;
          outputTokens: number;
          cacheReadTokens: number;
          cacheWriteTokens: number;
          reasoningTokens: number;
          totalTokens: number;
          costTotal: number;
        }>(),
      db
        .prepare(
          `SELECT
             COALESCE(SUM(sl.active_ms), 0) AS activeMs,
             COALESCE(SUM(sl.ui_wait_ms), 0) AS uiWaitMs
           FROM agent_run_daily_slices sl
           JOIN sessions s ON s.id = sl.session_id
           JOIN projects p ON p.id = s.project_id
           ${sliceWhere.sql}`,
        )
        .bind(...sliceWhere.params)
        .first<{ activeMs: number; uiWaitMs: number }>(),
      db
        .prepare(
          `SELECT
             COUNT(*) AS toolCalls,
             COALESCE(SUM(CASE
               WHEN NOT EXISTS (
                 SELECT 1 FROM tool_calls c
                 WHERE c.session_id = t.session_id
                   AND c.parent_tool_call_id = t.tool_call_id
               ) THEN 1 ELSE 0
             END), 0) AS toolLeafCalls,
             COALESCE(SUM(t.is_error), 0) AS toolErrors
           FROM tool_calls t
           JOIN sessions s ON s.id = t.session_id
           JOIN projects p ON p.id = s.project_id
           ${toolWhere.sql}`,
        )
        .bind(...toolWhere.params)
        .first<{ toolCalls: number; toolLeafCalls: number; toolErrors: number }>(),
      db
        .prepare(
          `SELECT MAX(ts) AS lastEventMs FROM (
             SELECT MAX(updated_at_ms) AS ts FROM sessions
             UNION ALL
             SELECT MAX(created_at_ms) AS ts FROM llm_calls
             UNION ALL
             SELECT MAX(created_at_ms) AS ts FROM prompts
           )`,
        )
        .first<{ lastEventMs: number | null }>(),
      db
        .prepare(
          `SELECT pr.local_date AS localDate, COUNT(*) AS prompts
           FROM prompts pr
           JOIN sessions s ON s.id = pr.session_id
           JOIN projects p ON p.id = s.project_id
           ${promptWhere.sql}
           GROUP BY pr.local_date
           ORDER BY pr.local_date ASC`,
        )
        .bind(...promptWhere.params)
        .all<{ localDate: string; prompts: number }>(),
      db
        .prepare(
          `SELECT
             l.local_date AS localDate,
             COALESCE(SUM(l.total_tokens), 0) AS totalTokens,
             COALESCE(SUM(l.cost_total), 0) AS costTotal
           FROM llm_calls l
           JOIN sessions s ON s.id = l.session_id
           JOIN projects p ON p.id = s.project_id
           ${llmAndPrefix}
           GROUP BY l.local_date
           ORDER BY l.local_date ASC`,
        )
        .bind(...llmWhere.params)
        .all<{ localDate: string; totalTokens: number; costTotal: number }>(),
      db
        .prepare(
          `SELECT sl.local_date AS localDate, COALESCE(SUM(sl.active_ms), 0) AS activeMs
           FROM agent_run_daily_slices sl
           JOIN sessions s ON s.id = sl.session_id
           JOIN projects p ON p.id = s.project_id
           ${sliceWhere.sql}
           GROUP BY sl.local_date
           ORDER BY sl.local_date ASC`,
        )
        .bind(...sliceWhere.params)
        .all<{ localDate: string; activeMs: number }>(),
      db
        .prepare(
          `SELECT t.local_date AS localDate, COUNT(*) AS toolCalls
           FROM tool_calls t
           JOIN sessions s ON s.id = t.session_id
           JOIN projects p ON p.id = s.project_id
           ${toolWhere.sql}
           GROUP BY t.local_date
           ORDER BY t.local_date ASC`,
        )
        .bind(...toolWhere.params)
        .all<{ localDate: string; toolCalls: number }>(),
      db
        .prepare("SELECT DISTINCT name FROM projects ORDER BY name ASC")
        .all<{ name: string }>(),
      db
        .prepare("SELECT DISTINCT agent FROM sessions ORDER BY agent ASC")
        .all<{ agent: string }>(),
    ]);

  const dayMap = new Map<
    string,
    { localDate: string; prompts: number; totalTokens: number; costTotal: number; activeMs: number; toolCalls: number }
  >();

  const ensureDay = (date: string) => {
    let row = dayMap.get(date);
    if (!row) {
      row = { localDate: date, prompts: 0, totalTokens: 0, costTotal: 0, activeMs: 0, toolCalls: 0 };
      dayMap.set(date, row);
    }
    return row;
  };

  if (filter.startDate && filter.endDate) {
    for (const d of enumerateDates(filter.startDate, filter.endDate)) {
      ensureDay(d);
    }
  }

  for (const r of dailyPrompts.results) ensureDay(r.localDate).prompts = r.prompts;
  for (const r of dailyLlm.results) {
    const d = ensureDay(r.localDate);
    d.totalTokens = r.totalTokens;
    d.costTotal = r.costTotal;
  }
  for (const r of dailySlices.results) ensureDay(r.localDate).activeMs = r.activeMs;
  for (const r of dailyTools.results) ensureDay(r.localDate).toolCalls = r.toolCalls;

  const timeseries = Array.from(dayMap.values()).sort((a, b) => a.localDate.localeCompare(b.localDate));

  const inputTokens = llmStats?.inputTokens ?? 0;
  const cacheReadTokens = llmStats?.cacheReadTokens ?? 0;
  const cacheDenom = inputTokens + cacheReadTokens;
  const toolCalls = toolStats?.toolCalls ?? 0;
  const toolErrors = toolStats?.toolErrors ?? 0;

  return {
    filter,
    availableProjects: projectList.results.map((r) => r.name),
    availableAgents: agentList.results.map((r) => r.agent),
    totals: {
      prompts: promptStats?.prompts ?? 0,
      sessions: promptStats?.sessions ?? 0,
      llmCalls: llmStats?.llmCalls ?? 0,
      inputTokens,
      outputTokens: llmStats?.outputTokens ?? 0,
      cacheReadTokens,
      cacheWriteTokens: llmStats?.cacheWriteTokens ?? 0,
      reasoningTokens: llmStats?.reasoningTokens ?? 0,
      totalTokens: llmStats?.totalTokens ?? 0,
      cacheHitRate: cacheDenom > 0 ? cacheReadTokens / cacheDenom : 0,
      costTotal: llmStats?.costTotal ?? 0,
      activeMs: sliceStats?.activeMs ?? 0,
      uiWaitMs: sliceStats?.uiWaitMs ?? 0,
      toolCalls,
      toolLeafCalls: toolStats?.toolLeafCalls ?? 0,
      toolErrors,
      toolErrorRate: toolCalls > 0 ? toolErrors / toolCalls : 0,
      lastEventMs: lastSyncRow?.lastEventMs ?? null,
    },
    timeseries,
  };
}

export async function getAgents(db: D1Database, filter: StatsFilter) {
  const promptWhere = buildWhere(filter, "pr.local_date");
  const llmWhere = buildWhere(filter, "l.local_date");
  const llmAndPrefix = llmWhere.sql ? `${llmWhere.sql} AND l.deduped = 0` : "WHERE l.deduped = 0";
  const sliceWhere = buildWhere(filter, "sl.local_date");
  const toolWhere = buildWhere(filter, "t.local_date");

  const baseClauses: string[] = [];
  const baseParams: unknown[] = [];
  if (filter.project) {
    baseClauses.push("p.name = ?");
    baseParams.push(filter.project);
  }
  if (filter.agent) {
    baseClauses.push("s.agent = ?");
    baseParams.push(filter.agent);
  }
  const baseWhere = baseClauses.length > 0 ? `WHERE ${baseClauses.join(" AND ")}` : "";

  const [baseRows, promptRows, llmRows, sliceRows, toolRows] = await Promise.all([
    db
      .prepare(
        `SELECT s.agent AS agent, COUNT(DISTINCT s.id) AS sessions
         FROM sessions s
         JOIN projects p ON p.id = s.project_id
         ${baseWhere}
         GROUP BY s.agent`,
      )
      .bind(...baseParams)
      .all<{ agent: string; sessions: number }>(),
    db
      .prepare(
        `SELECT s.agent AS agent, COUNT(*) AS prompts
         FROM prompts pr
         JOIN sessions s ON s.id = pr.session_id
         JOIN projects p ON p.id = s.project_id
         ${promptWhere.sql}
         GROUP BY s.agent`,
      )
      .bind(...promptWhere.params)
      .all<{ agent: string; prompts: number }>(),
    db
      .prepare(
        `SELECT
           s.agent AS agent,
           COUNT(*) AS llmCalls,
           COALESCE(SUM(l.total_tokens), 0) AS totalTokens,
           COALESCE(SUM(l.cost_total), 0) AS costTotal
         FROM llm_calls l
         JOIN sessions s ON s.id = l.session_id
         JOIN projects p ON p.id = s.project_id
         ${llmAndPrefix}
         GROUP BY s.agent`,
      )
      .bind(...llmWhere.params)
      .all<{ agent: string; llmCalls: number; totalTokens: number; costTotal: number }>(),
    db
      .prepare(
        `SELECT s.agent AS agent, COALESCE(SUM(sl.active_ms), 0) AS activeMs
         FROM agent_run_daily_slices sl
         JOIN sessions s ON s.id = sl.session_id
         JOIN projects p ON p.id = s.project_id
         ${sliceWhere.sql}
         GROUP BY s.agent`,
      )
      .bind(...sliceWhere.params)
      .all<{ agent: string; activeMs: number }>(),
    db
      .prepare(
        `SELECT s.agent AS agent, COUNT(*) AS toolCalls
         FROM tool_calls t
         JOIN sessions s ON s.id = t.session_id
         JOIN projects p ON p.id = s.project_id
         ${toolWhere.sql}
         GROUP BY s.agent`,
      )
      .bind(...toolWhere.params)
      .all<{ agent: string; toolCalls: number }>(),
  ]);

  const map = new Map<
    string,
    {
      agent: string;
      sessions: number;
      prompts: number;
      llmCalls: number;
      totalTokens: number;
      costTotal: number;
      activeMs: number;
      toolCalls: number;
    }
  >();

  for (const r of baseRows.results) {
    map.set(r.agent, {
      agent: r.agent,
      sessions: r.sessions,
      prompts: 0,
      llmCalls: 0,
      totalTokens: 0,
      costTotal: 0,
      activeMs: 0,
      toolCalls: 0,
    });
  }
  for (const r of promptRows.results) {
    const item = map.get(r.agent);
    if (item) item.prompts = r.prompts;
  }
  for (const r of llmRows.results) {
    const item = map.get(r.agent);
    if (item) {
      item.llmCalls = r.llmCalls;
      item.totalTokens = r.totalTokens;
      item.costTotal = r.costTotal;
    }
  }
  for (const r of sliceRows.results) {
    const item = map.get(r.agent);
    if (item) item.activeMs = r.activeMs;
  }
  for (const r of toolRows.results) {
    const item = map.get(r.agent);
    if (item) item.toolCalls = r.toolCalls;
  }

  return Array.from(map.values()).sort(
    (a, b) => b.costTotal - a.costTotal || b.activeMs - a.activeMs || a.agent.localeCompare(b.agent),
  );
}

export async function getProjects(db: D1Database, filter: StatsFilter) {
  const promptWhere = buildWhere(filter, "pr.local_date");
  const llmWhere = buildWhere(filter, "l.local_date");
  const llmAndPrefix = llmWhere.sql ? `${llmWhere.sql} AND l.deduped = 0` : "WHERE l.deduped = 0";
  const sliceWhere = buildWhere(filter, "sl.local_date");

  const projClauses: string[] = [];
  const projParams: unknown[] = [];
  if (filter.project) {
    projClauses.push("p.name = ?");
    projParams.push(filter.project);
  }
  if (filter.agent) {
    projClauses.push("s.agent = ?");
    projParams.push(filter.agent);
  }
  const projClause = projClauses.length > 0 ? `WHERE ${projClauses.join(" AND ")}` : "";
  const joinType = filter.agent ? "INNER JOIN" : "LEFT JOIN";

  const [baseRows, promptRows, llmRows, sliceRows] = await Promise.all([
    db
      .prepare(
        `SELECT
           p.name AS name,
           COUNT(DISTINCT p.machine_id) AS machineCount,
           COUNT(DISTINCT s.id) AS sessions
         FROM projects p
         ${joinType} sessions s ON s.project_id = p.id
         ${projClause}
         GROUP BY p.name`,
      )
      .bind(...projParams)
      .all<{ name: string; machineCount: number; sessions: number }>(),
    db
      .prepare(
        `SELECT p.name AS name, COUNT(*) AS prompts
         FROM prompts pr
         JOIN sessions s ON s.id = pr.session_id
         JOIN projects p ON p.id = s.project_id
         ${promptWhere.sql}
         GROUP BY p.name`,
      )
      .bind(...promptWhere.params)
      .all<{ name: string; prompts: number }>(),
    db
      .prepare(
        `SELECT
           p.name AS name,
           COALESCE(SUM(l.total_tokens), 0) AS totalTokens,
           COALESCE(SUM(l.cost_total), 0) AS costTotal
         FROM llm_calls l
         JOIN sessions s ON s.id = l.session_id
         JOIN projects p ON p.id = s.project_id
         ${llmAndPrefix}
         GROUP BY p.name`,
      )
      .bind(...llmWhere.params)
      .all<{ name: string; totalTokens: number; costTotal: number }>(),
    db
      .prepare(
        `SELECT p.name AS name, COALESCE(SUM(sl.active_ms), 0) AS activeMs
         FROM agent_run_daily_slices sl
         JOIN sessions s ON s.id = sl.session_id
         JOIN projects p ON p.id = s.project_id
         ${sliceWhere.sql}
         GROUP BY p.name`,
      )
      .bind(...sliceWhere.params)
      .all<{ name: string; activeMs: number }>(),
  ]);

  const map = new Map<
    string,
    { name: string; machineCount: number; sessions: number; prompts: number; totalTokens: number; costTotal: number; activeMs: number }
  >();
  for (const r of baseRows.results) {
    map.set(r.name, {
      name: r.name,
      machineCount: r.machineCount,
      sessions: r.sessions,
      prompts: 0,
      totalTokens: 0,
      costTotal: 0,
      activeMs: 0,
    });
  }
  for (const r of promptRows.results) {
    const item = map.get(r.name);
    if (item) item.prompts = r.prompts;
  }
  for (const r of llmRows.results) {
    const item = map.get(r.name);
    if (item) {
      item.totalTokens = r.totalTokens;
      item.costTotal = r.costTotal;
    }
  }
  for (const r of sliceRows.results) {
    const item = map.get(r.name);
    if (item) item.activeMs = r.activeMs;
  }

  return Array.from(map.values()).sort(
    (a, b) => b.costTotal - a.costTotal || b.activeMs - a.activeMs || a.name.localeCompare(b.name),
  );
}

export async function getModels(db: D1Database, filter: StatsFilter) {
  const where = buildWhere(filter, "l.local_date");
  const fullWhere = where.sql ? `${where.sql} AND l.deduped = 0` : "WHERE l.deduped = 0";

  const [modelsRes, thinkingRes] = await Promise.all([
    db
      .prepare(
        `SELECT
           l.provider AS provider,
           l.model_id AS modelId,
           COUNT(*) AS calls,
           COALESCE(SUM(l.input_tokens), 0) AS inputTokens,
           COALESCE(SUM(l.output_tokens), 0) AS outputTokens,
           COALESCE(SUM(l.cache_read_tokens), 0) AS cacheReadTokens,
           COALESCE(SUM(l.cache_write_tokens), 0) AS cacheWriteTokens,
           COALESCE(SUM(l.reasoning_tokens), 0) AS reasoningTokens,
           COALESCE(SUM(l.total_tokens), 0) AS totalTokens,
           COALESCE(SUM(l.cost_total), 0) AS costTotal
         FROM llm_calls l
         JOIN sessions s ON s.id = l.session_id
         JOIN projects p ON p.id = s.project_id
         ${fullWhere}
         GROUP BY l.provider, l.model_id
         ORDER BY costTotal DESC, totalTokens DESC`,
      )
      .bind(...where.params)
      .all<{
        provider: string;
        modelId: string;
        calls: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        reasoningTokens: number;
        totalTokens: number;
        costTotal: number;
      }>(),
    db
      .prepare(
        `SELECT
           l.provider AS provider,
           l.model_id AS modelId,
           COALESCE(l.thinking_level, 'default') AS thinkingLevel,
           COUNT(*) AS calls,
           COALESCE(SUM(l.total_tokens), 0) AS totalTokens,
           COALESCE(SUM(l.cost_total), 0) AS costTotal
         FROM llm_calls l
         JOIN sessions s ON s.id = l.session_id
         JOIN projects p ON p.id = s.project_id
         ${fullWhere}
         GROUP BY l.provider, l.model_id, COALESCE(l.thinking_level, 'default')
         ORDER BY calls DESC`,
      )
      .bind(...where.params)
      .all<{
        provider: string;
        modelId: string;
        thinkingLevel: string;
        calls: number;
        totalTokens: number;
        costTotal: number;
      }>(),
  ]);

  const byKey = new Map<string, Array<{ thinkingLevel: string; calls: number; totalTokens: number; costTotal: number }>>();
  for (const row of thinkingRes.results) {
    const key = `${row.provider}\0${row.modelId}`;
    const list = byKey.get(key) ?? [];
    list.push({
      thinkingLevel: row.thinkingLevel,
      calls: row.calls,
      totalTokens: row.totalTokens,
      costTotal: row.costTotal,
    });
    byKey.set(key, list);
  }

  return modelsRes.results.map((m) => ({
    ...m,
    thinkingBreakdown: byKey.get(`${m.provider}\0${m.modelId}`) ?? [],
  }));
}

export async function getTools(db: D1Database, filter: StatsFilter) {
  const where = buildWhere(filter, "t.local_date");

  const res = await db
    .prepare(
      `SELECT
         t.tool_name AS toolName,
         COUNT(*) AS totalCalls,
         COALESCE(SUM(CASE
           WHEN NOT EXISTS (
             SELECT 1 FROM tool_calls c
             WHERE c.session_id = t.session_id
               AND c.parent_tool_call_id = t.tool_call_id
           ) THEN 1 ELSE 0
         END), 0) AS leafCalls,
         COALESCE(SUM(CASE WHEN t.parent_tool_call_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS nestedCalls,
         COALESCE(SUM(t.is_error), 0) AS errors,
         COALESCE(SUM(t.blocked), 0) AS blocked,
         AVG(t.duration_ms) AS avgDurationMs
       FROM tool_calls t
       JOIN sessions s ON s.id = t.session_id
       JOIN projects p ON p.id = s.project_id
       ${where.sql}
       GROUP BY t.tool_name
       ORDER BY totalCalls DESC, toolName ASC`,
    )
    .bind(...where.params)
    .all<{
      toolName: string;
      totalCalls: number;
      leafCalls: number;
      nestedCalls: number;
      errors: number;
      blocked: number;
      avgDurationMs: number | null;
    }>();

  const totals = res.results.reduce(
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

  return { rows: res.results, totals };
}

export async function getSessions(db: D1Database, filter: StatsFilter, limit = 30) {
  const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filter.project) {
    clauses.push("p.name = ?");
    params.push(filter.project);
  }
  if (filter.agent) {
    clauses.push("s.agent = ?");
    params.push(filter.agent);
  }
  if (filter.startDate && filter.endDate) {
    clauses.push(
      `(EXISTS (SELECT 1 FROM prompts pr WHERE pr.session_id = s.id AND pr.local_date >= ? AND pr.local_date <= ?)
        OR EXISTS (SELECT 1 FROM llm_calls l WHERE l.session_id = s.id AND l.deduped = 0 AND l.local_date >= ? AND l.local_date <= ?)
        OR EXISTS (SELECT 1 FROM agent_run_daily_slices sl WHERE sl.session_id = s.id AND sl.local_date >= ? AND sl.local_date <= ?))`,
    );
    params.push(
      filter.startDate,
      filter.endDate,
      filter.startDate,
      filter.endDate,
      filter.startDate,
      filter.endDate,
    );
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const res = await db
    .prepare(
      `SELECT
         s.id AS id,
         p.name AS projectName,
         s.agent AS agent,
         s.mode AS mode,
         s.git_branch AS gitBranch,
         s.session_name AS sessionName,
         s.is_subagent AS isSubagent,
         s.started_at_ms AS startedAtMs,
         s.ended_at_ms AS endedAtMs,
         (SELECT COUNT(*) FROM prompts pr WHERE pr.session_id = s.id) AS prompts,
         (SELECT COALESCE(SUM(l.total_tokens), 0) FROM llm_calls l WHERE l.session_id = s.id AND l.deduped = 0) AS totalTokens,
         (SELECT COALESCE(SUM(l.cost_total), 0) FROM llm_calls l WHERE l.session_id = s.id AND l.deduped = 0) AS costTotal,
         (SELECT COALESCE(SUM(sl.active_ms), 0) FROM agent_run_daily_slices sl WHERE sl.session_id = s.id) AS activeMs
       FROM sessions s
       JOIN projects p ON p.id = s.project_id
       ${whereSql}
       ORDER BY s.started_at_ms DESC
       LIMIT ?`,
    )
    .bind(...params, safeLimit)
    .all<{
      id: string;
      projectName: string;
      agent: string;
      mode: string;
      gitBranch: string | null;
      sessionName: string | null;
      isSubagent: number;
      startedAtMs: number;
      endedAtMs: number | null;
      prompts: number;
      totalTokens: number;
      costTotal: number;
      activeMs: number;
    }>();

  return res.results;
}
