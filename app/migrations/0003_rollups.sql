-- Rollup-first D1 schema (v3): drop raw fact tables & unused indexes,
-- extend sessions with precomputed summary fields, and add WITHOUT ROWID rollup tables.
-- Must stay free of PRAGMA statements for Cloudflare D1 compatibility.

DROP TABLE IF EXISTS telemetry_events;
DROP TABLE IF EXISTS agent_run_daily_slices;
DROP TABLE IF EXISTS agent_runs;
DROP TABLE IF EXISTS tool_calls;
DROP TABLE IF EXISTS llm_calls;
DROP TABLE IF EXISTS prompts;

DROP INDEX IF EXISTS idx_projects_updated;
DROP INDEX IF EXISTS idx_sessions_updated;
DROP INDEX IF EXISTS idx_sessions_parent;
DROP INDEX IF EXISTS idx_sessions_project;
DROP INDEX IF EXISTS idx_sessions_agent;

ALTER TABLE sessions ADD COLUMN prompts_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN llm_calls_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN cost_total REAL NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN active_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN first_local_date TEXT;
ALTER TABLE sessions ADD COLUMN last_local_date TEXT;

CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_agent_started ON sessions(agent, started_at_ms DESC);

CREATE TABLE IF NOT EXISTS session_days (
  local_date TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  agent TEXT NOT NULL DEFAULT 'pi',
  has_prompts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (local_date, session_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS daily_stats (
  local_date TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  agent TEXT NOT NULL DEFAULT 'pi',
  prompts INTEGER NOT NULL DEFAULT 0,
  llm_calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_total REAL NOT NULL DEFAULT 0,
  active_ms INTEGER NOT NULL DEFAULT 0,
  ui_wait_ms INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_leaf_calls INTEGER NOT NULL DEFAULT 0,
  tool_errors INTEGER NOT NULL DEFAULT 0,
  last_event_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (local_date, machine_id, project_id, agent)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS daily_model_stats (
  local_date TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  agent TEXT NOT NULL DEFAULT 'pi',
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  thinking_level TEXT NOT NULL DEFAULT 'default',
  calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_total REAL NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (local_date, machine_id, project_id, agent, provider, model_id, thinking_level)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS daily_tool_stats (
  local_date TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  agent TEXT NOT NULL DEFAULT 'pi',
  tool_name TEXT NOT NULL,
  total_calls INTEGER NOT NULL DEFAULT 0,
  leaf_calls INTEGER NOT NULL DEFAULT 0,
  nested_calls INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0,
  duration_ms_sum INTEGER NOT NULL DEFAULT 0,
  duration_count INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (local_date, machine_id, project_id, agent, tool_name)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value_int INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

INSERT OR IGNORE INTO sync_meta (key, value_int) VALUES ('data_version', 1), ('last_event_ms', 0);
