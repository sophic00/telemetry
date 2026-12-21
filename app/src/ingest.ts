const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_ROWS = 2_000;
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

export async function handleIngest(request: Request, db: D1Database): Promise<Response> {
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return Response.json({ ok: false, error: "Payload exceeds 2 MB limit" }, { status: 413 });
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return Response.json({ ok: false, error: "Failed to read request body" }, { status: 400 });
  }

  if (rawText.length > MAX_BODY_BYTES) {
    return Response.json({ ok: false, error: "Payload exceeds 2 MB limit" }, { status: 413 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  if (!isRecord(parsed)) {
    return Response.json({ ok: false, error: "JSON body must be an object" }, { status: 400 });
  }

  try {
    const projects = asArray(parsed.projects, "projects");
    const sessions = asArray(parsed.sessions, "sessions");
    const agentRuns = asArray(parsed.agent_runs, "agent_runs");
    const slices = asArray(parsed.agent_run_daily_slices, "agent_run_daily_slices");
    const prompts = asArray(parsed.prompts, "prompts");
    const llmCalls = asArray(parsed.llm_calls, "llm_calls");
    const toolCalls = asArray(parsed.tool_calls, "tool_calls");
    const telemetryEvents = asArray(parsed.telemetry_events, "telemetry_events");

    const totalRows =
      projects.length +
      sessions.length +
      agentRuns.length +
      slices.length +
      prompts.length +
      llmCalls.length +
      toolCalls.length +
      telemetryEvents.length;

    if (totalRows > MAX_TOTAL_ROWS) {
      return Response.json(
        { ok: false, error: `Batch exceeds ${MAX_TOTAL_ROWS} row limit` },
        { status: 400 },
      );
    }

    const statements: D1PreparedStatement[] = [];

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
             WHERE excluded.updated_at_ms >= projects.updated_at_ms`,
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
      const rawAgent = asOptStr(s.agent);
      const agent = rawAgent && rawAgent.trim().length > 0 ? rawAgent.trim() : "pi";
      statements.push(
        db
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
               updated_at_ms = excluded.updated_at_ms
             WHERE excluded.updated_at_ms >= sessions.updated_at_ms`,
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
            asInt(s.updated_at_ms, "sessions.updated_at_ms"),
          ),
      );
    }

    for (const r of agentRuns) {
      if (!isRecord(r)) throw new ValidationError("Invalid agent_runs row");
      statements.push(
        db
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
               updated_at_ms = excluded.updated_at_ms
             WHERE excluded.updated_at_ms >= agent_runs.updated_at_ms`,
          )
          .bind(
            asStr(r.id, "agent_runs.id"),
            asStr(r.machine_id, "agent_runs.machine_id"),
            asStr(r.session_id, "agent_runs.session_id"),
            asOptInt(r.pid),
            asStr(r.status, "agent_runs.status"),
            asInt(r.started_at_ms, "agent_runs.started_at_ms"),
            asOptInt(r.ended_at_ms),
            asInt(r.last_heartbeat_ms, "agent_runs.last_heartbeat_ms"),
            asInt(r.ui_wait_ms, "agent_runs.ui_wait_ms", 0),
            asInt(r.active_ms, "agent_runs.active_ms", 0),
            asInt(r.updated_at_ms, "agent_runs.updated_at_ms"),
          ),
      );
    }

    for (const sl of slices) {
      if (!isRecord(sl)) throw new ValidationError("Invalid agent_run_daily_slices row");
      statements.push(
        db
          .prepare(
            `INSERT INTO agent_run_daily_slices (
               run_id, local_date, machine_id, session_id, active_ms, ui_wait_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(run_id, local_date) DO UPDATE SET
               active_ms = excluded.active_ms,
               ui_wait_ms = excluded.ui_wait_ms,
               updated_at_ms = excluded.updated_at_ms
             WHERE excluded.updated_at_ms >= agent_run_daily_slices.updated_at_ms`,
          )
          .bind(
            asStr(sl.run_id, "slices.run_id"),
            asStr(sl.local_date, "slices.local_date"),
            asStr(sl.machine_id, "slices.machine_id"),
            asStr(sl.session_id, "slices.session_id"),
            asInt(sl.active_ms, "slices.active_ms", 0),
            asInt(sl.ui_wait_ms, "slices.ui_wait_ms", 0),
            asInt(sl.updated_at_ms, "slices.updated_at_ms"),
          ),
      );
    }

    for (const pr of prompts) {
      if (!isRecord(pr)) throw new ValidationError("Invalid prompt row");
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO prompts (
               id, machine_id, session_id, local_date, source, delivery_mode,
               char_count, image_count, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            asStr(pr.id, "prompts.id"),
            asStr(pr.machine_id, "prompts.machine_id"),
            asStr(pr.session_id, "prompts.session_id"),
            asStr(pr.local_date, "prompts.local_date"),
            asStr(pr.source, "prompts.source"),
            asStr(pr.delivery_mode, "prompts.delivery_mode"),
            asInt(pr.char_count, "prompts.char_count", 0),
            asInt(pr.image_count, "prompts.image_count", 0),
            asInt(pr.created_at_ms, "prompts.created_at_ms"),
          ),
      );
    }

    for (const l of llmCalls) {
      if (!isRecord(l)) throw new ValidationError("Invalid llm_calls row");
      statements.push(
        db
          .prepare(
            `INSERT INTO llm_calls (
               id, machine_id, session_id, local_date, source, provider, model_id,
               selected_model, thinking_level, stop_reason,
               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
               reasoning_tokens, total_tokens,
               cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total,
               cost_from_provider, duration_ms, deduped, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               cost_input = excluded.cost_input,
               cost_output = excluded.cost_output,
               cost_cache_read = excluded.cost_cache_read,
               cost_cache_write = excluded.cost_cache_write,
               cost_total = excluded.cost_total,
               cost_from_provider = excluded.cost_from_provider
             WHERE llm_calls.cost_total = 0 AND excluded.cost_total > 0`,
          )
          .bind(
            asStr(l.id, "llm_calls.id"),
            asStr(l.machine_id, "llm_calls.machine_id"),
            asStr(l.session_id, "llm_calls.session_id"),
            asStr(l.local_date, "llm_calls.local_date"),
            asStr(l.source, "llm_calls.source"),
            asStr(l.provider, "llm_calls.provider"),
            asStr(l.model_id, "llm_calls.model_id"),
            asOptStr(l.selected_model),
            asOptStr(l.thinking_level),
            asOptStr(l.stop_reason),
            asInt(l.input_tokens, "llm_calls.input_tokens", 0),
            asInt(l.output_tokens, "llm_calls.output_tokens", 0),
            asInt(l.cache_read_tokens, "llm_calls.cache_read_tokens", 0),
            asInt(l.cache_write_tokens, "llm_calls.cache_write_tokens", 0),
            asInt(l.reasoning_tokens, "llm_calls.reasoning_tokens", 0),
            asInt(l.total_tokens, "llm_calls.total_tokens", 0),
            asNum(l.cost_input),
            asNum(l.cost_output),
            asNum(l.cost_cache_read),
            asNum(l.cost_cache_write),
            asNum(l.cost_total),
            asInt(l.cost_from_provider, "llm_calls.cost_from_provider", 0),
            asOptInt(l.duration_ms),
            asInt(l.deduped, "llm_calls.deduped", 0),
            asInt(l.created_at_ms, "llm_calls.created_at_ms"),
          ),
      );
    }

    for (const t of toolCalls) {
      if (!isRecord(t)) throw new ValidationError("Invalid tool_calls row");
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO tool_calls (
               id, machine_id, session_id, local_date, tool_call_id,
               parent_tool_call_id, tool_name, duration_ms, is_error, blocked, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            asStr(t.id, "tool_calls.id"),
            asStr(t.machine_id, "tool_calls.machine_id"),
            asStr(t.session_id, "tool_calls.session_id"),
            asStr(t.local_date, "tool_calls.local_date"),
            asStr(t.tool_call_id, "tool_calls.tool_call_id"),
            asOptStr(t.parent_tool_call_id),
            asStr(t.tool_name, "tool_calls.tool_name"),
            asOptInt(t.duration_ms),
            asInt(t.is_error, "tool_calls.is_error", 0),
            asInt(t.blocked, "tool_calls.blocked", 0),
            asInt(t.created_at_ms, "tool_calls.created_at_ms"),
          ),
      );
    }

    for (const ev of telemetryEvents) {
      if (!isRecord(ev)) throw new ValidationError("Invalid telemetry_events row");
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO telemetry_events (
               id, machine_id, session_id, local_date, event_type, metadata_json, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            asStr(ev.id, "telemetry_events.id"),
            asStr(ev.machine_id, "telemetry_events.machine_id"),
            asOptStr(ev.session_id),
            asStr(ev.local_date, "telemetry_events.local_date"),
            asStr(ev.event_type, "telemetry_events.event_type"),
            asOptStr(ev.metadata_json),
            asInt(ev.created_at_ms, "telemetry_events.created_at_ms"),
          ),
      );
    }

    for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK) {
      await db.batch(statements.slice(i, i + D1_BATCH_CHUNK));
    }

    return Response.json({
      ok: true,
      applied: {
        projects: projects.length,
        sessions: sessions.length,
        agent_runs: agentRuns.length,
        agent_run_daily_slices: slices.length,
        prompts: prompts.length,
        llm_calls: llmCalls.length,
        tool_calls: toolCalls.length,
        telemetry_events: telemetryEvents.length,
      },
    });
  } catch (err) {
    if (err instanceof ValidationError) {
      return Response.json({ ok: false, error: err.message }, { status: 400 });
    }
    throw err;
  }
}
