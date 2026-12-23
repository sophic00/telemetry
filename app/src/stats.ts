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

function buildRollupFilter(
  filter: StatsFilter,
  alias: string,
  options: { includeDate?: boolean; forceJoinProjects?: boolean } = {},
): { joinSql: string; whereSql: string; params: unknown[] } {
  const includeDate = options.includeDate ?? true;
  const joinSql = options.forceJoinProjects || filter.project ? `JOIN projects p ON p.id = ${alias}.project_id` : "";

  const clauses: string[] = [];
  const params: unknown[] = [];

  if (includeDate && filter.startDate && filter.endDate) {
    clauses.push(`${alias}.local_date >= ? AND ${alias}.local_date <= ?`);
    params.push(filter.startDate, filter.endDate);
  }
  if (filter.project) {
    clauses.push("p.name = ?");
    params.push(filter.project);
  }
  if (filter.agent) {
    clauses.push(`${alias}.agent = ?`);
    params.push(filter.agent);
  }

  return {
    joinSql,
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function andClause(whereSql: string, extra: string): string {
  return whereSql ? `${whereSql} AND ${extra}` : `WHERE ${extra}`;
}

export async function getDataVersion(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT value_int FROM sync_meta WHERE key = 'data_version'")
    .first<{ value_int: number }>();
  return row?.value_int ?? 0;
}

interface DailyAggRow {
  localDate: string;
  prompts: number;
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

interface ModelAggRow {
  provider: string;
  modelId: string;
  thinkingLevel: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costTotal: number;
}

interface ToolAggRow {
  toolName: string;
  totalCalls: number;
  leafCalls: number;
  nestedCalls: number;
  errors: number;
  blocked: number;
  durationMsSum: number;
  durationCount: number;
}

interface DailyAgentPoint {
  localDate: string;
  agent: string;
  prompts: number;
  totalTokens: number;
  costTotal: number;
  activeMs: number;
  toolLeafCalls: number;
}

function buildSummaryFromDaily(
  filter: StatsFilter,
  dailyRows: DailyAggRow[],
  sessionsWithPrompts: number,
  lastEventMsRaw: number | null,
  availableProjects: string[],
  availableAgents: string[],
) {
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

  let prompts = 0;
  let llmCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let costTotal = 0;
  let activeMs = 0;
  let uiWaitMs = 0;
  let toolCalls = 0;
  let toolLeafCalls = 0;
  let toolErrors = 0;

  for (const r of dailyRows) {
    prompts += r.prompts;
    llmCalls += r.llmCalls;
    inputTokens += r.inputTokens;
    outputTokens += r.outputTokens;
    cacheReadTokens += r.cacheReadTokens;
    cacheWriteTokens += r.cacheWriteTokens;
    reasoningTokens += r.reasoningTokens;
    totalTokens += r.totalTokens;
    costTotal += r.costTotal;
    activeMs += r.activeMs;
    uiWaitMs += r.uiWaitMs;
    toolCalls += r.toolCalls;
    toolLeafCalls += r.toolLeafCalls;
    toolErrors += r.toolErrors;

    const d = ensureDay(r.localDate);
    d.prompts += r.prompts;
    d.totalTokens += r.totalTokens;
    d.costTotal += r.costTotal;
    d.activeMs += r.activeMs;
    d.toolCalls += r.toolCalls;
  }

  const timeseries = Array.from(dayMap.values()).sort((a, b) => a.localDate.localeCompare(b.localDate));
  const cacheDenom = inputTokens + cacheReadTokens;

  return {
    filter,
    availableProjects,
    availableAgents,
    totals: {
      prompts,
      sessions: sessionsWithPrompts,
      llmCalls,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      cacheHitRate: cacheDenom > 0 ? cacheReadTokens / cacheDenom : 0,
      costTotal,
      activeMs,
      uiWaitMs,
      toolCalls,
      toolLeafCalls,
      toolErrors,
      toolErrorRate: toolCalls > 0 ? toolErrors / toolCalls : 0,
      lastEventMs: lastEventMsRaw && lastEventMsRaw > 0 ? lastEventMsRaw : null,
    },
    timeseries,
  };
}

const DAILY_STATS_SUM_COLS = `
  COALESCE(SUM(d.prompts), 0) AS prompts,
  COALESCE(SUM(d.llm_calls), 0) AS llmCalls,
  COALESCE(SUM(d.input_tokens), 0) AS inputTokens,
  COALESCE(SUM(d.output_tokens), 0) AS outputTokens,
  COALESCE(SUM(d.cache_read_tokens), 0) AS cacheReadTokens,
  COALESCE(SUM(d.cache_write_tokens), 0) AS cacheWriteTokens,
  COALESCE(SUM(d.reasoning_tokens), 0) AS reasoningTokens,
  COALESCE(SUM(d.total_tokens), 0) AS totalTokens,
  COALESCE(SUM(d.cost_total), 0) AS costTotal,
  COALESCE(SUM(d.active_ms), 0) AS activeMs,
  COALESCE(SUM(d.ui_wait_ms), 0) AS uiWaitMs,
  COALESCE(SUM(d.tool_calls), 0) AS toolCalls,
  COALESCE(SUM(d.tool_leaf_calls), 0) AS toolLeafCalls,
  COALESCE(SUM(d.tool_errors), 0) AS toolErrors`;

async function queryPromptSessionCount(db: D1Database, filter: StatsFilter): Promise<number> {
  const sdFilter = buildRollupFilter(filter, "sd");
  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT sd.session_id) AS sessions
       FROM session_days sd
       ${sdFilter.joinSql}
       ${andClause(sdFilter.whereSql, "sd.has_prompts = 1")}`,
    )
    .bind(...sdFilter.params)
    .first<{ sessions: number }>();
  return row?.sessions ?? 0;
}

async function queryLastEventMs(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare("SELECT value_int AS lastEventMs FROM sync_meta WHERE key = 'last_event_ms'")
    .first<{ lastEventMs: number | null }>();
  return row?.lastEventMs ?? null;
}

export async function getSummary(db: D1Database, filter: StatsFilter) {
  const dFilter = buildRollupFilter(filter, "d");

  const [dailyRes, sessionsWithPrompts, lastEventMs, projectList, agentList] = await Promise.all([
    db
      .prepare(
        `SELECT d.local_date AS localDate, ${DAILY_STATS_SUM_COLS}
         FROM daily_stats d
         ${dFilter.joinSql}
         ${dFilter.whereSql}
         GROUP BY d.local_date
         ORDER BY d.local_date ASC`,
      )
      .bind(...dFilter.params)
      .all<DailyAggRow>(),
    queryPromptSessionCount(db, filter),
    queryLastEventMs(db),
    db.prepare("SELECT DISTINCT name FROM projects ORDER BY name ASC").all<{ name: string }>(),
    db.prepare("SELECT DISTINCT agent FROM sessions ORDER BY agent ASC").all<{ agent: string }>(),
  ]);

  return buildSummaryFromDaily(
    filter,
    dailyRes.results,
    sessionsWithPrompts,
    lastEventMs,
    projectList.results.map((r) => r.name),
    agentList.results.map((r) => r.agent),
  );
}

export async function getAgents(db: D1Database, filter: StatsFilter) {
  const sFilter = buildRollupFilter(filter, "s", { includeDate: false });
  const dFilter = buildRollupFilter(filter, "d");

  const [baseRows, aggRows] = await Promise.all([
    db
      .prepare(
        `SELECT s.agent AS agent, COUNT(*) AS sessions
         FROM sessions s
         ${sFilter.joinSql}
         ${sFilter.whereSql}
         GROUP BY s.agent`,
      )
      .bind(...sFilter.params)
      .all<{ agent: string; sessions: number }>(),
    db
      .prepare(
        `SELECT
           d.agent AS agent,
           COALESCE(SUM(d.prompts), 0) AS prompts,
           COALESCE(SUM(d.llm_calls), 0) AS llmCalls,
           COALESCE(SUM(d.total_tokens), 0) AS totalTokens,
           COALESCE(SUM(d.cost_total), 0) AS costTotal,
           COALESCE(SUM(d.active_ms), 0) AS activeMs,
           COALESCE(SUM(d.tool_calls), 0) AS toolCalls
         FROM daily_stats d
         ${dFilter.joinSql}
         ${dFilter.whereSql}
         GROUP BY d.agent`,
      )
      .bind(...dFilter.params)
      .all<{
        agent: string;
        prompts: number;
        llmCalls: number;
        totalTokens: number;
        costTotal: number;
        activeMs: number;
        toolCalls: number;
      }>(),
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
  for (const r of aggRows.results) {
    const item = map.get(r.agent);
    if (item) {
      item.prompts = r.prompts;
      item.llmCalls = r.llmCalls;
      item.totalTokens = r.totalTokens;
      item.costTotal = r.costTotal;
      item.activeMs = r.activeMs;
      item.toolCalls = r.toolCalls;
    }
  }

  return Array.from(map.values()).sort(
    (a, b) => b.costTotal - a.costTotal || b.activeMs - a.activeMs || a.agent.localeCompare(b.agent),
  );
}

export async function getProjects(db: D1Database, filter: StatsFilter) {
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
  const projWhere = projClauses.length > 0 ? `WHERE ${projClauses.join(" AND ")}` : "";
  const joinType = filter.agent ? "INNER JOIN" : "LEFT JOIN";
  const dFilter = buildRollupFilter(filter, "d", { forceJoinProjects: true });

  const [baseRows, aggRows] = await Promise.all([
    db
      .prepare(
        `SELECT
           p.name AS name,
           COUNT(DISTINCT p.machine_id) AS machineCount,
           COUNT(DISTINCT s.id) AS sessions
         FROM projects p
         ${joinType} sessions s ON s.project_id = p.id
         ${projWhere}
         GROUP BY p.name`,
      )
      .bind(...projParams)
      .all<{ name: string; machineCount: number; sessions: number }>(),
    db
      .prepare(
        `SELECT
           p.name AS name,
           COALESCE(SUM(d.prompts), 0) AS prompts,
           COALESCE(SUM(d.total_tokens), 0) AS totalTokens,
           COALESCE(SUM(d.cost_total), 0) AS costTotal,
           COALESCE(SUM(d.active_ms), 0) AS activeMs
         FROM daily_stats d
         ${dFilter.joinSql}
         ${dFilter.whereSql}
         GROUP BY p.name`,
      )
      .bind(...dFilter.params)
      .all<{ name: string; prompts: number; totalTokens: number; costTotal: number; activeMs: number }>(),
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
  for (const r of aggRows.results) {
    const item = map.get(r.name);
    if (item) {
      item.prompts = r.prompts;
      item.totalTokens = r.totalTokens;
      item.costTotal = r.costTotal;
      item.activeMs = r.activeMs;
    }
  }

  return Array.from(map.values()).sort(
    (a, b) => b.costTotal - a.costTotal || b.activeMs - a.activeMs || a.name.localeCompare(b.name),
  );
}

export async function getModels(db: D1Database, filter: StatsFilter) {
  const mFilter = buildRollupFilter(filter, "m");

  const res = await db
    .prepare(
      `SELECT
         m.provider AS provider,
         m.model_id AS modelId,
         m.thinking_level AS thinkingLevel,
         COALESCE(SUM(m.calls), 0) AS calls,
         COALESCE(SUM(m.input_tokens), 0) AS inputTokens,
         COALESCE(SUM(m.output_tokens), 0) AS outputTokens,
         COALESCE(SUM(m.cache_read_tokens), 0) AS cacheReadTokens,
         COALESCE(SUM(m.cache_write_tokens), 0) AS cacheWriteTokens,
         COALESCE(SUM(m.reasoning_tokens), 0) AS reasoningTokens,
         COALESCE(SUM(m.total_tokens), 0) AS totalTokens,
         COALESCE(SUM(m.cost_total), 0) AS costTotal
       FROM daily_model_stats m
       ${mFilter.joinSql}
       ${mFilter.whereSql}
       GROUP BY m.provider, m.model_id, m.thinking_level`,
    )
    .bind(...mFilter.params)
    .all<ModelAggRow>();

  const byModel = new Map<
    string,
    {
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
      thinkingBreakdown: Array<{ thinkingLevel: string; calls: number; totalTokens: number; costTotal: number }>;
    }
  >();

  for (const r of res.results) {
    const key = `${r.provider}\0${r.modelId}`;
    let entry = byModel.get(key);
    if (!entry) {
      entry = {
        provider: r.provider,
        modelId: r.modelId,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costTotal: 0,
        thinkingBreakdown: [],
      };
      byModel.set(key, entry);
    }
    entry.calls += r.calls;
    entry.inputTokens += r.inputTokens;
    entry.outputTokens += r.outputTokens;
    entry.cacheReadTokens += r.cacheReadTokens;
    entry.cacheWriteTokens += r.cacheWriteTokens;
    entry.reasoningTokens += r.reasoningTokens;
    entry.totalTokens += r.totalTokens;
    entry.costTotal += r.costTotal;
    entry.thinkingBreakdown.push({
      thinkingLevel: r.thinkingLevel,
      calls: r.calls,
      totalTokens: r.totalTokens,
      costTotal: r.costTotal,
    });
  }

  const models = Array.from(byModel.values());
  for (const m of models) {
    m.thinkingBreakdown.sort((a, b) => b.calls - a.calls || a.thinkingLevel.localeCompare(b.thinkingLevel));
  }
  models.sort(
    (a, b) =>
      b.costTotal - a.costTotal ||
      b.totalTokens - a.totalTokens ||
      a.provider.localeCompare(b.provider) ||
      a.modelId.localeCompare(b.modelId),
  );
  return models;
}

export async function getTools(db: D1Database, filter: StatsFilter) {
  const tFilter = buildRollupFilter(filter, "t");

  const res = await db
    .prepare(
      `SELECT
         t.tool_name AS toolName,
         COALESCE(SUM(t.total_calls), 0) AS totalCalls,
         COALESCE(SUM(t.leaf_calls), 0) AS leafCalls,
         COALESCE(SUM(t.nested_calls), 0) AS nestedCalls,
         COALESCE(SUM(t.errors), 0) AS errors,
         COALESCE(SUM(t.blocked), 0) AS blocked,
         COALESCE(SUM(t.duration_ms_sum), 0) AS durationMsSum,
         COALESCE(SUM(t.duration_count), 0) AS durationCount
       FROM daily_tool_stats t
       ${tFilter.joinSql}
       ${tFilter.whereSql}
       GROUP BY t.tool_name
       ORDER BY totalCalls DESC, toolName ASC`,
    )
    .bind(...tFilter.params)
    .all<ToolAggRow>();

  const rows = res.results.map((r) => ({
    toolName: r.toolName,
    totalCalls: r.totalCalls,
    leafCalls: r.leafCalls,
    nestedCalls: r.nestedCalls,
    errors: r.errors,
    blocked: r.blocked,
    avgDurationMs: r.durationCount > 0 ? r.durationMsSum / r.durationCount : null,
  }));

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
      "s.id IN (SELECT DISTINCT sd.session_id FROM session_days sd WHERE sd.local_date >= ? AND sd.local_date <= ?)",
    );
    params.push(filter.startDate, filter.endDate);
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
         s.prompts_count AS prompts,
         s.total_tokens AS totalTokens,
         s.cost_total AS costTotal,
         s.active_ms AS activeMs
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

/**
 * Consolidated dashboard loader that reads each rollup table at most once.
 */
export async function getDashboard(db: D1Database, filter: StatsFilter) {
  const dFilter = buildRollupFilter(filter, "d");

  const [projectsRes, sessCountsRes, dailyRes, sessionsWithPrompts, models, tools, lastEventMs] =
    await Promise.all([
      db.prepare("SELECT id, name, machine_id AS machineId FROM projects").all<{
        id: string;
        name: string;
        machineId: string;
      }>(),
      db
        .prepare("SELECT project_id AS projectId, agent, COUNT(*) AS sessions FROM sessions GROUP BY project_id, agent")
        .all<{ projectId: string; agent: string; sessions: number }>(),
      db
        .prepare(
          `SELECT d.local_date AS localDate, d.project_id AS projectId, d.agent AS agent, ${DAILY_STATS_SUM_COLS}
           FROM daily_stats d
           ${dFilter.joinSql}
           ${dFilter.whereSql}
           GROUP BY d.local_date, d.project_id, d.agent`,
        )
        .bind(...dFilter.params)
        .all<DailyAggRow & { projectId: string; agent: string }>(),
      queryPromptSessionCount(db, filter),
      getModels(db, filter),
      getTools(db, filter),
      queryLastEventMs(db),
    ]);

  const projectById = new Map<string, { name: string; machineId: string }>();
  const availableProjectSet = new Set<string>();
  const projectMachines = new Map<string, Set<string>>();
  const projectMap = new Map<
    string,
    { name: string; machineCount: number; sessions: number; prompts: number; totalTokens: number; costTotal: number; activeMs: number }
  >();

  const ensureProject = (name: string, machineId: string) => {
    let machines = projectMachines.get(name);
    if (!machines) {
      machines = new Set<string>();
      projectMachines.set(name, machines);
    }
    machines.add(machineId);
    let entry = projectMap.get(name);
    if (!entry) {
      entry = {
        name,
        machineCount: 0,
        sessions: 0,
        prompts: 0,
        totalTokens: 0,
        costTotal: 0,
        activeMs: 0,
      };
      projectMap.set(name, entry);
    }
    return entry;
  };

  for (const p of projectsRes.results) {
    projectById.set(p.id, { name: p.name, machineId: p.machineId });
    availableProjectSet.add(p.name);
    if (!filter.agent && (!filter.project || p.name === filter.project)) {
      ensureProject(p.name, p.machineId);
    }
  }

  const availableAgentSet = new Set<string>();
  const agentMap = new Map<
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

  for (const s of sessCountsRes.results) {
    availableAgentSet.add(s.agent);
    const proj = projectById.get(s.projectId);
    if (filter.project && proj?.name !== filter.project) continue;
    if (filter.agent && s.agent !== filter.agent) continue;

    let agentEntry = agentMap.get(s.agent);
    if (!agentEntry) {
      agentEntry = {
        agent: s.agent,
        sessions: 0,
        prompts: 0,
        llmCalls: 0,
        totalTokens: 0,
        costTotal: 0,
        activeMs: 0,
        toolCalls: 0,
      };
      agentMap.set(s.agent, agentEntry);
    }
    agentEntry.sessions += s.sessions;

    if (proj) {
      ensureProject(proj.name, proj.machineId).sessions += s.sessions;
    }
  }

  for (const [name, item] of projectMap.entries()) {
    item.machineCount = projectMachines.get(name)?.size ?? 0;
  }

  for (const r of dailyRes.results) {
    const agentEntry = agentMap.get(r.agent);
    if (agentEntry) {
      agentEntry.prompts += r.prompts;
      agentEntry.llmCalls += r.llmCalls;
      agentEntry.totalTokens += r.totalTokens;
      agentEntry.costTotal += r.costTotal;
      agentEntry.activeMs += r.activeMs;
      agentEntry.toolCalls += r.toolCalls;
    }

    const projName = projectById.get(r.projectId)?.name;
    if (projName) {
      const projEntry = projectMap.get(projName);
      if (projEntry) {
        projEntry.prompts += r.prompts;
        projEntry.totalTokens += r.totalTokens;
        projEntry.costTotal += r.costTotal;
        projEntry.activeMs += r.activeMs;
      }
    }
  }

  const dailyAgentMap = new Map<string, DailyAgentPoint>();
  for (const r of dailyRes.results) {
    const key = `${r.localDate}\0${r.agent}`;
    let point = dailyAgentMap.get(key);
    if (!point) {
      point = {
        localDate: r.localDate,
        agent: r.agent,
        prompts: 0,
        totalTokens: 0,
        costTotal: 0,
        activeMs: 0,
        toolLeafCalls: 0,
      };
      dailyAgentMap.set(key, point);
    }
    point.prompts += r.prompts;
    point.totalTokens += r.totalTokens;
    point.costTotal += r.costTotal;
    point.activeMs += r.activeMs;
    point.toolLeafCalls += r.toolLeafCalls;
  }
  const dailyByAgent = Array.from(dailyAgentMap.values()).sort(
    (a, b) => a.localDate.localeCompare(b.localDate) || a.agent.localeCompare(b.agent),
  );

  const availableProjects = Array.from(availableProjectSet).sort((a, b) => a.localeCompare(b));
  const availableAgents = Array.from(availableAgentSet).sort((a, b) => a.localeCompare(b));

  const summary = buildSummaryFromDaily(
    filter,
    dailyRes.results,
    sessionsWithPrompts,
    lastEventMs,
    availableProjects,
    availableAgents,
  );
  const agents = Array.from(agentMap.values()).sort(
    (a, b) => b.costTotal - a.costTotal || b.activeMs - a.activeMs || a.agent.localeCompare(b.agent),
  );
  const projects = Array.from(projectMap.values()).sort(
    (a, b) => b.costTotal - a.costTotal || b.activeMs - a.activeMs || a.name.localeCompare(b.name),
  );

  return { filter, summary, dailyByAgent, agents, projects, models, tools };
}
