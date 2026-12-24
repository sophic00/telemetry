const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_ROWS = 5_000;
const D1_BATCH_CHUNK = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asStr(v: unknown, field: string): string {
  if (typeof v !== "string" || v.length === 0) {
    throw new ValidationError(`Expected non-empty string for ${field}`);
  }
  return v;
}

function asOptStr(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  throw new ValidationError("Expected optional string");
}

const CLEAR_TABLES = [
  "daily_tool_stats",
  "daily_model_stats",
  "daily_stats",
  "session_days",
] as const;

function asOptStrDefault(v: unknown, fallback: string): string {
  const s = asOptStr(v)?.trim();
  return s ? s : fallback;
}

function asInt(v: unknown, field: string, fallback?: number): number {
  if (v === undefined && fallback !== undefined) return fallback;
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  throw new ValidationError(`Expected number for ${field}`);
}

function asOptInt(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  throw new ValidationError("Expected optional number");
}

function asNum(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  throw new ValidationError("Expected finite number");
}

function asArray(val: unknown, name: string): unknown[] {
  if (val === undefined) return [];
  if (!Array.isArray(val)) throw new ValidationError(`${name} must be an array`);
  return val;
}

class ValidationError extends Error {}

async function readBodyText(
  request: Request,
  maxBytes: number,
): Promise<{ text: string } | { error: 400 | 413 }> {
  const cl = request.headers.get("Content-Length");
  if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl) > maxBytes) {
    return { error: 413 };
  }
  if (!request.body) return { text: "" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { error: 413 };
      }
      chunks.push(value);
    }
  } catch {
    return { error: 400 };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes) };
  } catch {
    return { error: 400 };
  }
}

export async function handleIngest(request: Request, db: D1Database): Promise<Response> {
  const read = await readBodyText(request, MAX_BODY_BYTES);
  if ("error" in read) {
    return Response.json(
      { ok: false, error: read.error === 413 ? "Payload exceeds 2 MB limit" : "Failed to read request body" },
      { status: read.error },
    );
  }
  const rawText = read.text;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  if (!isRecord(parsed)) {
    return Response.json({ ok: false, error: "JSON body must be an object" }, { status: 400 });
  }

  if (parsed.version !== 2) {
    return Response.json(
      { ok: false, error: "Unsupported ingest payload version; expected version 2 (rollups)" },
      { status: 400 },
    );
  }

  try {
    const projects = asArray(parsed.projects, "projects");
    const sessions = asArray(parsed.sessions, "sessions");
    const clearDays = asArray(parsed.clear_days, "clear_days");
    const sessionDays = asArray(parsed.session_days, "session_days");
    const dailyStats = asArray(parsed.daily_stats, "daily_stats");
    const dailyModelStats = asArray(parsed.daily_model_stats, "daily_model_stats");
    const dailyToolStats = asArray(parsed.daily_tool_stats, "daily_tool_stats");

    const totalRows =
      projects.length +
      sessions.length +
      sessionDays.length +
      dailyStats.length +
      dailyModelStats.length +
      dailyToolStats.length;

    if (totalRows > MAX_TOTAL_ROWS || clearDays.length > 500) {
      return Response.json(
        { ok: false, error: `Batch exceeds ${MAX_TOTAL_ROWS} row limit` },
        { status: 400 },
      );
    }

    const statements: D1PreparedStatement[] = [];
    let maxEventMs = 0;

    for (const p of projects) {
      if (!isRecord(p)) throw new ValidationError("Invalid project row");
      statements.push(
        db
          .prepare(
            `INSERT INTO projects (id, machine_id, name, root_path, repo_remote, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               root_path = excluded.root_path,
               repo_remote = COALESCE(excluded.repo_remote, projects.repo_remote),
               updated_at_ms = excluded.updated_at_ms
             WHERE excluded.updated_at_ms >= projects.updated_at_ms
               AND (
                 projects.name != excluded.name
                 OR projects.root_path != excluded.root_path
                 OR (excluded.repo_remote IS NOT NULL AND projects.repo_remote IS NOT excluded.repo_remote)
               )`,
          )
          .bind(
            asStr(p.id, "projects.id"),
            asStr(p.machine_id, "projects.machine_id"),
            asStr(p.name, "projects.name"),
            asStr(p.root_path, "projects.root_path"),
            asOptStr(p.repo_remote),
            asInt(p.created_at_ms, "projects.created_at_ms"),
            asInt(p.updated_at_ms, "projects.updated_at_ms"),
          ),
      );
    }

    for (const s of sessions) {
      if (!isRecord(s)) throw new ValidationError("Invalid session row");
      const agent = asOptStrDefault(s.agent, "pi");
      const updatedAtMs = asInt(s.updated_at_ms, "sessions.updated_at_ms");
      if (updatedAtMs > maxEventMs) maxEventMs = updatedAtMs;

      statements.push(
        db
          .prepare(
            `INSERT INTO sessions (
               id, machine_id, project_id, agent, mode, git_branch, session_name,
               is_subagent, parent_session_id, is_ephemeral,
               started_at_ms, ended_at_ms, updated_at_ms,
               prompts_count, llm_calls_count, total_tokens, cost_total, active_ms,
               first_local_date, last_local_date
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
               updated_at_ms = excluded.updated_at_ms,
               prompts_count = excluded.prompts_count,
               llm_calls_count = excluded.llm_calls_count,
               total_tokens = excluded.total_tokens,
               cost_total = excluded.cost_total,
               active_ms = excluded.active_ms,
               first_local_date = excluded.first_local_date,
               last_local_date = excluded.last_local_date
             WHERE excluded.updated_at_ms >= sessions.updated_at_ms
               AND (
                 sessions.project_id != excluded.project_id
                 OR sessions.agent != excluded.agent
                 OR sessions.mode != excluded.mode
                 OR COALESCE(excluded.git_branch, sessions.git_branch) IS NOT sessions.git_branch
                 OR COALESCE(excluded.session_name, sessions.session_name) IS NOT sessions.session_name
                 OR MAX(sessions.is_subagent, excluded.is_subagent) != sessions.is_subagent
                 OR COALESCE(excluded.parent_session_id, sessions.parent_session_id) IS NOT sessions.parent_session_id
                 OR sessions.is_ephemeral != excluded.is_ephemeral
                 OR COALESCE(excluded.ended_at_ms, sessions.ended_at_ms) IS NOT sessions.ended_at_ms
                 OR sessions.prompts_count != excluded.prompts_count
                 OR sessions.llm_calls_count != excluded.llm_calls_count
                 OR sessions.total_tokens != excluded.total_tokens
                 OR ABS(sessions.cost_total - excluded.cost_total) > 1e-12
                 OR sessions.active_ms != excluded.active_ms
                 OR sessions.first_local_date IS NOT excluded.first_local_date
                 OR sessions.last_local_date IS NOT excluded.last_local_date
               )`,
          )
          .bind(
            asStr(s.id, "sessions.id"),
            asStr(s.machine_id, "sessions.machine_id"),
            asStr(s.project_id, "sessions.project_id"),
            agent,
            asStr(s.mode, "sessions.mode"),
            asOptStr(s.git_branch),
            asOptStr(s.session_name),
            asInt(s.is_subagent, "sessions.is_subagent", 0),
            asOptStr(s.parent_session_id),
            asInt(s.is_ephemeral, "sessions.is_ephemeral", 0),
            asInt(s.started_at_ms, "sessions.started_at_ms"),
            asOptInt(s.ended_at_ms),
            updatedAtMs,
            asInt(s.prompts_count, "sessions.prompts_count", 0),
            asInt(s.llm_calls_count, "sessions.llm_calls_count", 0),
            asInt(s.total_tokens, "sessions.total_tokens", 0),
            asNum(s.cost_total),
            asInt(s.active_ms, "sessions.active_ms", 0),
            asOptStr(s.first_local_date),
            asOptStr(s.last_local_date),
          ),
      );
    }

    for (const cd of clearDays) {
      if (!isRecord(cd)) throw new ValidationError("Invalid clear_days entry");
      const machineId = asStr(cd.machine_id, "clear_days.machine_id");
      const localDate = asStr(cd.local_date, "clear_days.local_date");
      for (const table of CLEAR_TABLES) {
        statements.push(
          db.prepare(`DELETE FROM ${table} WHERE local_date = ? AND machine_id = ?`).bind(localDate, machineId),
        );
      }
    }

    for (const sd of sessionDays) {
      if (!isRecord(sd)) throw new ValidationError("Invalid session_days row");
      const agent = asOptStrDefault(sd.agent, "pi");
      statements.push(
        db
          .prepare(
            `INSERT INTO session_days (
               local_date, machine_id, session_id, project_id, agent, has_prompts
             ) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(local_date, session_id) DO UPDATE SET
               machine_id = excluded.machine_id,
               project_id = excluded.project_id,
               agent = excluded.agent,
               has_prompts = excluded.has_prompts
             WHERE session_days.machine_id != excluded.machine_id
                OR session_days.project_id != excluded.project_id
                OR session_days.agent != excluded.agent
                OR session_days.has_prompts != excluded.has_prompts`,
          )
          .bind(
            asStr(sd.local_date, "session_days.local_date"),
            asStr(sd.machine_id, "session_days.machine_id"),
            asStr(sd.session_id, "session_days.session_id"),
            asStr(sd.project_id, "session_days.project_id"),
            agent,
            asInt(sd.has_prompts, "session_days.has_prompts", 0),
          ),
      );
    }

    for (const ds of dailyStats) {
      if (!isRecord(ds)) throw new ValidationError("Invalid daily_stats row");
      const agent = asOptStrDefault(ds.agent, "pi");
      const lastEventMs = asOptInt(ds.last_event_ms);
      if (lastEventMs !== null && lastEventMs > maxEventMs) maxEventMs = lastEventMs;

      statements.push(
        db
          .prepare(
            `INSERT INTO daily_stats (
               local_date, machine_id, project_id, agent,
               prompts, llm_calls,
               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
               cost_total, active_ms, ui_wait_ms,
               tool_calls, tool_leaf_calls, tool_errors,
               last_event_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(local_date, machine_id, project_id, agent) DO UPDATE SET
               prompts = excluded.prompts,
               llm_calls = excluded.llm_calls,
               input_tokens = excluded.input_tokens,
               output_tokens = excluded.output_tokens,
               cache_read_tokens = excluded.cache_read_tokens,
               cache_write_tokens = excluded.cache_write_tokens,
               reasoning_tokens = excluded.reasoning_tokens,
               total_tokens = excluded.total_tokens,
               cost_total = excluded.cost_total,
               active_ms = excluded.active_ms,
               ui_wait_ms = excluded.ui_wait_ms,
               tool_calls = excluded.tool_calls,
               tool_leaf_calls = excluded.tool_leaf_calls,
               tool_errors = excluded.tool_errors,
               last_event_ms = excluded.last_event_ms,
               updated_at_ms = excluded.updated_at_ms
             WHERE excluded.updated_at_ms >= daily_stats.updated_at_ms
               AND (
                 daily_stats.prompts != excluded.prompts
                 OR daily_stats.llm_calls != excluded.llm_calls
                 OR daily_stats.input_tokens != excluded.input_tokens
                 OR daily_stats.output_tokens != excluded.output_tokens
                 OR daily_stats.cache_read_tokens != excluded.cache_read_tokens
                 OR daily_stats.cache_write_tokens != excluded.cache_write_tokens
                 OR daily_stats.reasoning_tokens != excluded.reasoning_tokens
                 OR daily_stats.total_tokens != excluded.total_tokens
                 OR ABS(daily_stats.cost_total - excluded.cost_total) > 1e-12
                 OR daily_stats.active_ms != excluded.active_ms
                 OR daily_stats.ui_wait_ms != excluded.ui_wait_ms
                 OR daily_stats.tool_calls != excluded.tool_calls
                 OR daily_stats.tool_leaf_calls != excluded.tool_leaf_calls
                 OR daily_stats.tool_errors != excluded.tool_errors
                 OR daily_stats.last_event_ms IS NOT excluded.last_event_ms
               )`,
          )
          .bind(
            asStr(ds.local_date, "daily_stats.local_date"),
            asStr(ds.machine_id, "daily_stats.machine_id"),
            asStr(ds.project_id, "daily_stats.project_id"),
            agent,
            asInt(ds.prompts, "daily_stats.prompts", 0),
            asInt(ds.llm_calls, "daily_stats.llm_calls", 0),
            asInt(ds.input_tokens, "daily_stats.input_tokens", 0),
            asInt(ds.output_tokens, "daily_stats.output_tokens", 0),
            asInt(ds.cache_read_tokens, "daily_stats.cache_read_tokens", 0),
            asInt(ds.cache_write_tokens, "daily_stats.cache_write_tokens", 0),
            asInt(ds.reasoning_tokens, "daily_stats.reasoning_tokens", 0),
            asInt(ds.total_tokens, "daily_stats.total_tokens", 0),
            asNum(ds.cost_total),
            asInt(ds.active_ms, "daily_stats.active_ms", 0),
            asInt(ds.ui_wait_ms, "daily_stats.ui_wait_ms", 0),
            asInt(ds.tool_calls, "daily_stats.tool_calls", 0),
            asInt(ds.tool_leaf_calls, "daily_stats.tool_leaf_calls", 0),
            asInt(ds.tool_errors, "daily_stats.tool_errors", 0),
            lastEventMs,
            asInt(ds.updated_at_ms, "daily_stats.updated_at_ms"),
          ),
      );
    }

    for (const dm of dailyModelStats) {
      if (!isRecord(dm)) throw new ValidationError("Invalid daily_model_stats row");
      const agent = asOptStrDefault(dm.agent, "pi");
      const thinkingLevel = asOptStrDefault(dm.thinking_level, "default");

      statements.push(
        db
          .prepare(
            `INSERT INTO daily_model_stats (
               local_date, machine_id, project_id, agent,
               provider, model_id, thinking_level,
               calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
               reasoning_tokens, total_tokens, cost_total, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(local_date, machine_id, project_id, agent, provider, model_id, thinking_level) DO UPDATE SET
               calls = excluded.calls,
               input_tokens = excluded.input_tokens,
               output_tokens = excluded.output_tokens,
               cache_read_tokens = excluded.cache_read_tokens,
               cache_write_tokens = excluded.cache_write_tokens,
               reasoning_tokens = excluded.reasoning_tokens,
               total_tokens = excluded.total_tokens,
               cost_total = excluded.cost_total,
               updated_at_ms = excluded.updated_at_ms
             WHERE excluded.updated_at_ms >= daily_model_stats.updated_at_ms
               AND (
                 daily_model_stats.calls != excluded.calls
                 OR daily_model_stats.input_tokens != excluded.input_tokens
                 OR daily_model_stats.output_tokens != excluded.output_tokens
                 OR daily_model_stats.cache_read_tokens != excluded.cache_read_tokens
                 OR daily_model_stats.cache_write_tokens != excluded.cache_write_tokens
                 OR daily_model_stats.reasoning_tokens != excluded.reasoning_tokens
                 OR daily_model_stats.total_tokens != excluded.total_tokens
                 OR ABS(daily_model_stats.cost_total - excluded.cost_total) > 1e-12
               )`,
          )
          .bind(
            asStr(dm.local_date, "daily_model_stats.local_date"),
            asStr(dm.machine_id, "daily_model_stats.machine_id"),
            asStr(dm.project_id, "daily_model_stats.project_id"),
            agent,
            asStr(dm.provider, "daily_model_stats.provider"),
            asStr(dm.model_id, "daily_model_stats.model_id"),
            thinkingLevel,
            asInt(dm.calls, "daily_model_stats.calls", 0),
            asInt(dm.input_tokens, "daily_model_stats.input_tokens", 0),
            asInt(dm.output_tokens, "daily_model_stats.output_tokens", 0),
            asInt(dm.cache_read_tokens, "daily_model_stats.cache_read_tokens", 0),
            asInt(dm.cache_write_tokens, "daily_model_stats.cache_write_tokens", 0),
            asInt(dm.reasoning_tokens, "daily_model_stats.reasoning_tokens", 0),
            asInt(dm.total_tokens, "daily_model_stats.total_tokens", 0),
            asNum(dm.cost_total),
            asInt(dm.updated_at_ms, "daily_model_stats.updated_at_ms"),
          ),
      );
    }

    for (const dt of dailyToolStats) {
      if (!isRecord(dt)) throw new ValidationError("Invalid daily_tool_stats row");
      const agent = asOptStrDefault(dt.agent, "pi");

      statements.push(
        db
          .prepare(
            `INSERT INTO daily_tool_stats (
               local_date, machine_id, project_id, agent, tool_name,
               total_calls, leaf_calls, nested_calls, errors, blocked,
               duration_ms_sum, duration_count, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(local_date, machine_id, project_id, agent, tool_name) DO UPDATE SET
               total_calls = excluded.total_calls,
               leaf_calls = excluded.leaf_calls,
               nested_calls = excluded.nested_calls,
               errors = excluded.errors,
               blocked = excluded.blocked,
               duration_ms_sum = excluded.duration_ms_sum,
               duration_count = excluded.duration_count,
               updated_at_ms = excluded.updated_at_ms
             WHERE excluded.updated_at_ms >= daily_tool_stats.updated_at_ms
               AND (
                 daily_tool_stats.total_calls != excluded.total_calls
                 OR daily_tool_stats.leaf_calls != excluded.leaf_calls
                 OR daily_tool_stats.nested_calls != excluded.nested_calls
                 OR daily_tool_stats.errors != excluded.errors
                 OR daily_tool_stats.blocked != excluded.blocked
                 OR daily_tool_stats.duration_ms_sum != excluded.duration_ms_sum
                 OR daily_tool_stats.duration_count != excluded.duration_count
               )`,
          )
          .bind(
            asStr(dt.local_date, "daily_tool_stats.local_date"),
            asStr(dt.machine_id, "daily_tool_stats.machine_id"),
            asStr(dt.project_id, "daily_tool_stats.project_id"),
            agent,
            asStr(dt.tool_name, "daily_tool_stats.tool_name"),
            asInt(dt.total_calls, "daily_tool_stats.total_calls", 0),
            asInt(dt.leaf_calls, "daily_tool_stats.leaf_calls", 0),
            asInt(dt.nested_calls, "daily_tool_stats.nested_calls", 0),
            asInt(dt.errors, "daily_tool_stats.errors", 0),
            asInt(dt.blocked, "daily_tool_stats.blocked", 0),
            asInt(dt.duration_ms_sum, "daily_tool_stats.duration_ms_sum", 0),
            asInt(dt.duration_count, "daily_tool_stats.duration_count", 0),
            asInt(dt.updated_at_ms, "daily_tool_stats.updated_at_ms"),
          ),
      );
    }

    let anyChanged = false;
    for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK) {
      const results = await db.batch(statements.slice(i, i + D1_BATCH_CHUNK));
      if (!anyChanged && results.some((r) => (r.meta?.changes ?? 0) > 0)) {
        anyChanged = true;
      }
    }

    if (anyChanged) {
      const metaStatements: D1PreparedStatement[] = [
        db.prepare(
          `INSERT INTO sync_meta (key, value_int) VALUES ('data_version', 1)
           ON CONFLICT(key) DO UPDATE SET value_int = sync_meta.value_int + 1`,
        ),
      ];
      if (maxEventMs > 0) {
        metaStatements.push(
          db
            .prepare(
              `INSERT INTO sync_meta (key, value_int) VALUES ('last_event_ms', ?)
               ON CONFLICT(key) DO UPDATE SET value_int = MAX(sync_meta.value_int, excluded.value_int)
               WHERE excluded.value_int > sync_meta.value_int`,
            )
            .bind(maxEventMs),
        );
      }
      await db.batch(metaStatements);
    }

    return Response.json({
      ok: true,
      version: 2,
      applied: {
        projects: projects.length,
        sessions: sessions.length,
        clear_days: clearDays.length,
        session_days: sessionDays.length,
        daily_stats: dailyStats.length,
        daily_model_stats: dailyModelStats.length,
        daily_tool_stats: dailyToolStats.length,
      },
    });
  } catch (err) {
    if (err instanceof ValidationError) {
      return Response.json({ ok: false, error: err.message }, { status: 400 });
    }
    throw err;
  }
}
