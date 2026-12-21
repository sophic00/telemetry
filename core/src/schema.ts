export const SCHEMA_VERSION = 3;

/**
 * Local raw relational schema matching `app/migrations/0001_initial.sql` + `0002_add_agent.sql`.
 * Cloudflare D1 stores pre-aggregated rollups via `app/migrations/0003_rollups.sql`.
 * Must stay free of PRAGMA statements so both node:sqlite and Cloudflare D1 apply it cleanly.
 */
export const SHARED_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  repo_remote TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  mode TEXT NOT NULL,
  git_branch TEXT,
  session_name TEXT,
  is_subagent INTEGER NOT NULL DEFAULT 0,
  parent_session_id TEXT,
  is_ephemeral INTEGER NOT NULL DEFAULT 0,
  started_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  agent TEXT NOT NULL DEFAULT 'pi'
);

CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  local_date TEXT NOT NULL,
  source TEXT NOT NULL,
  delivery_mode TEXT NOT NULL,
  char_count INTEGER NOT NULL DEFAULT 0,
  image_count INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_calls (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  local_date TEXT NOT NULL,
  source TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  selected_model TEXT,
  thinking_level TEXT,
  stop_reason TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_input REAL NOT NULL DEFAULT 0,
  cost_output REAL NOT NULL DEFAULT 0,
  cost_cache_read REAL NOT NULL DEFAULT 0,
  cost_cache_write REAL NOT NULL DEFAULT 0,
  cost_total REAL NOT NULL DEFAULT 0,
  cost_from_provider INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  deduped INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  local_date TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  parent_tool_call_id TEXT,
  tool_name TEXT NOT NULL,
  duration_ms INTEGER,
  is_error INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  pid INTEGER,
  status TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER,
  last_heartbeat_ms INTEGER NOT NULL,
  ui_wait_ms INTEGER NOT NULL DEFAULT 0,
  active_ms INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_run_daily_slices (
  run_id TEXT NOT NULL REFERENCES agent_runs(id),
  local_date TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  active_ms INTEGER NOT NULL DEFAULT 0,
  ui_wait_ms INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, local_date)
);

CREATE TABLE IF NOT EXISTS telemetry_events (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id),
  local_date TEXT NOT NULL,
  event_type TEXT NOT NULL,
  metadata_json TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_projects_updated ON projects(updated_at_ms);

CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);

CREATE INDEX IF NOT EXISTS idx_prompts_date ON prompts(local_date);
CREATE INDEX IF NOT EXISTS idx_prompts_session ON prompts(session_id);
CREATE INDEX IF NOT EXISTS idx_prompts_created ON prompts(created_at_ms);

CREATE INDEX IF NOT EXISTS idx_llm_calls_date ON llm_calls(local_date);
CREATE INDEX IF NOT EXISTS idx_llm_calls_session ON llm_calls(session_id);
CREATE INDEX IF NOT EXISTS idx_llm_calls_model ON llm_calls(provider, model_id);
CREATE INDEX IF NOT EXISTS idx_llm_calls_created ON llm_calls(created_at_ms);

CREATE INDEX IF NOT EXISTS idx_tool_calls_date ON tool_calls(local_date);
CREATE INDEX IF NOT EXISTS idx_tool_calls_session ON tool_calls(session_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_parent ON tool_calls(session_id, parent_tool_call_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_name ON tool_calls(tool_name);
CREATE INDEX IF NOT EXISTS idx_tool_calls_created ON tool_calls(created_at_ms);

CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs(machine_id, status);
CREATE INDEX IF NOT EXISTS idx_agent_runs_session ON agent_runs(session_id);
CREATE INDEX IF NOT EXISTS idx_agent_runs_updated ON agent_runs(updated_at_ms);

CREATE INDEX IF NOT EXISTS idx_slices_date ON agent_run_daily_slices(local_date);
CREATE INDEX IF NOT EXISTS idx_slices_session ON agent_run_daily_slices(session_id);
CREATE INDEX IF NOT EXISTS idx_slices_updated ON agent_run_daily_slices(updated_at_ms);

CREATE INDEX IF NOT EXISTS idx_telemetry_events_date ON telemetry_events(local_date);
CREATE INDEX IF NOT EXISTS idx_telemetry_events_created ON telemetry_events(created_at_ms);
`;

export const LOCAL_ONLY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_state (
  table_name TEXT PRIMARY KEY,
  cursor_ms INTEGER NOT NULL DEFAULT 0,
  cursor_id TEXT NOT NULL DEFAULT '',
  last_synced_at_ms INTEGER,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS sync_dirty (
  kind TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  dirty_ver INTEGER NOT NULL DEFAULT 1,
  dirty_at_ms INTEGER NOT NULL,
  replace_flag INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, entity_key)
);

CREATE TABLE IF NOT EXISTS sync_runtime (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_synced_at_ms INTEGER,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS hook_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS importer_cursors (
  source_key TEXT PRIMARY KEY,
  cursor_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
`;
