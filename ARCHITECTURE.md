# Agent Telemetry — Architecture

A **local-first, LLM-invisible** multi-agent telemetry system supporting **Pi**, **Claude Code**, **Antigravity**, and **OpenCode**, paired with a **Cloudflare Worker + D1 (SQLite)** ingest API and stats web dashboard.

## Design Principles

- **Shared zero-dependency core (`core/`):** Node's built-in `node:sqlite` (`WAL` mode + `busy_timeout = 5000`), forward-only migrations (v1 -> v2 adds `sessions.agent`, v2 -> v3 adds dirty-entity rollup sync tracking), FK-safe batched D1 rollup sync, and Git repo root grouping.
- **Rollup-first Cloudflare D1 (`app/`):** Local SQLite keeps all raw fact tables, while Cloudflare D1 (`app/migrations/0003_rollups.sql`) stores only `projects`, summarized `sessions`, and `WITHOUT ROWID` daily rollups (`session_days`, `daily_stats`, `daily_model_stats`, `daily_tool_stats`) plus `sync_meta` (`data_version`, `last_event_ms`) to stay comfortably inside the Cloudflare Free tier.
- **100% invisible to the LLM:** Registers zero tools, injects zero prompt text, and writes zero messages into conversation history.
- **Metadata only:** Never stores raw prompt text, model replies, tool arguments, or file contents.
- **Offline-safe & crash-resilient:** All agents write locally first into one shared SQLite DB with a shared `machine_id`, recover dead-PID runs, and sync batches to `/api/ingest` in background processes.

---

## System Topology

```mermaid
flowchart LR
    subgraph Agents["Coding Agents (Same machine_id)"]
        PI["Pi extension\n(in-process hooks)"]
        CC["Claude Code\n(settings.json hooks + JSONL)"]
        AG["Antigravity (2.0/IDE + CLI)\n(plugin hooks + transcript + summaries DB)"]
        OC["OpenCode v2\n(ctx.event.subscribe plugin + opencode.db ro)"]
    end

    PI --> CORE["core/\n(schema, db, project, time, model, sync)"]
    CC --> CLI["cli/ (agent-telemetry)"]
    AG --> CLI
    OC --> CLI
    CLI --> CORE

    CORE -->|"WAL + busy_timeout"| DB[("telemetry.sqlite\nShared Local Fact Tables")]
    DB -->|"Predefined SQL"| CMD["/telemetry & agent-telemetry stats"]
    DB -.->|"Dirty v2 rollup sync\n(Bearer INGEST_TOKEN + backoff)"| WORKER["Cloudflare Worker\nPOST /api/ingest & GET /api/stats/*"]
    WORKER --> D1[("Cloudflare D1\nDaily Rollups + Sessions")]
    WORKER --> UI["Workers Static Assets\nMulti-Agent Dashboard"]
```

---

## Agent Adapter Mapping

| Agent | Session Namespace | Live Capture | Historical / Token Source | Key Rules |
|---|---|---|---|---|
| **Pi** | raw UUID; child run ids namespaced as `<parent>:sub:<runId>` | In-process `pi.on(...)` | `extension/src/backfill.ts` + `agent-telemetry import pi` | `output` already includes `reasoning`; deduplicates parent `usage_entry:subagent` rows when child `llm_calls` exist; backfill incrementally refreshes backfill-owned sessions. |
| **Claude Code** | `cc:<id>`, `cc:<parent>:sub:<agent>` | `~/.claude/settings.json` command hooks | `~/.claude/projects/*/*.jsonl` (+ `subagents/*.jsonl`) | Deduplicates streaming `assistant` lines by `requestId`; allocates `cost-state` deltas proportionally by weighted tokens; excludes `PermissionRequest` wait intervals from active hours. |
| **Antigravity** | `ag:<conversationId>` | `~/.gemini/config/plugins/telemetry/hooks.json` | `~/.gemini/antigravity-cli` (CLI) or `~/.gemini/antigravity` (2.0/IDE): `transcript.jsonl` + read-only `conversation_summaries.db` | Strict protojson hook stdout (`{ decision: "allow" }` for `PreToolUse`/`Stop`, `{}` otherwise); strips effort suffix from model IDs (`gemini-4-neon-xhigh` -> `google / gemini-4-neon`, `xhigh`); resolves the data root from hook `transcriptPath`; skips transcript tools when live hook tools exist. |
| **OpenCode** | `oc:<id>` | `~/.config/opencode/plugins/telemetry.js` (`ctx.event.subscribe`: `session.execution.*`, `session.step.*`, `session.compaction.*`) | Read-only `~/.local/share/opencode/opencode.db` | Adds OpenCode's separate `tokens.reasoning` into `output_tokens` and `total_tokens`; tracks `time_updated` cursor incrementally. |

---

## Shared SQLite / D1 Schema (v2)

| Table | Type | Purpose | Sync / Conflict Rule |
|---|---|---|---|
| `projects` | Dimension | Maps Git repo root (collapsing worktrees & subdirs) or `cwd` to clean project names | Upsert where `excluded.updated_at_ms >= updated_at_ms` |
| `sessions` | Dimension | Logical session (`agent`, `mode`, `git_branch`, `is_subagent`, `parent_session_id`, `is_ephemeral`) | Upsert where `excluded.updated_at_ms >= updated_at_ms` |
| `prompts` | Fact | One row per confirmed user prompt (`local_date`, `delivery_mode`, `char_count`) | `INSERT OR IGNORE` by `id` |
| `llm_calls` | Fact | Tokens, cost, `provider`, `model_id`, `thinking_level`, `stop_reason`, `deduped` | `INSERT OR IGNORE` by `id` |
| `tool_calls` | Fact | `tool_name`, `parent_tool_call_id`, `duration_ms`, `is_error`, `blocked` | `INSERT OR IGNORE` by `id` |
| `agent_runs` | Fact | Active run span (`started_at_ms`, `ended_at_ms`, `last_heartbeat_ms`, `ui_wait_ms`, `status`) | Upsert where `excluded.updated_at_ms >= updated_at_ms` |
| `agent_run_daily_slices` | Fact | Midnight-split active milliseconds (`(run_id, local_date)` PK) | Upsert where `excluded.updated_at_ms >= updated_at_ms` |
| `telemetry_events` | Catch-all | Generic events (compactions, provider HTTP `>=400` errors, future metrics) | `INSERT OR IGNORE` by `id` |

Local-only SQLite tables (never synced to D1): `schema_migrations`, `sync_state` (legacy), `sync_dirty`, `sync_runtime`, `hook_state`, `importer_cursors`.

---

## Cloudflare D1 Rollup Schema (v3)

Cloudflare D1 drops raw fact tables (`prompts`, `llm_calls`, `tool_calls`, `agent_runs`, `agent_run_daily_slices`, `telemetry_events`) and keeps compact `WITHOUT ROWID` tables with zero secondary indexes on the rollups:

| Table | Primary Key | Purpose |
|---|---|---|
| `projects` | `id` | Project metadata per machine |
| `sessions` | `id` | Session metadata + precomputed `prompts_count`, `llm_calls_count`, `total_tokens`, `cost_total`, `active_ms`, `first_local_date`, `last_local_date` (indexed on `started_at_ms DESC` and `(agent, started_at_ms DESC)`) |
| `session_days` | `(local_date, session_id)` | Active session presence per day + `has_prompts` for exact `COUNT(DISTINCT session_id)` and date-filtered session lists |
| `daily_stats` | `(local_date, machine_id, project_id, agent)` | Daily KPI totals & timeseries |
| `daily_model_stats` | `(local_date, machine_id, project_id, agent, provider, model_id, thinking_level)` | Daily model & thinking-level rollups |
| `daily_tool_stats` | `(local_date, machine_id, project_id, agent, tool_name)` | Daily tool counts, leaf/nested counts, errors, blocked, and `duration_ms_sum` / `duration_count` |
| `sync_meta` | `key` | Tracks `data_version` (cache busting key) and `last_event_ms` |

---

## Dirty-Entity Sync & Versioned Dashboard Caching

- **Exact dirty tracking (`sync_dirty`):** Every local mutation marks only the affected `project`, `session`, or `day` entity dirty with a monotonically incrementing `dirty_ver`. Concurrent mutations during an in-flight sync survive `DELETE ... WHERE dirty_ver <= ?`.
- **FK-safe staging:** `TelemetryDb.getPendingSyncBatch(limit)` drains all dirty `projects`, then all dirty `sessions`, before sending dirty `day` rollup buckets (payload `version: 2`, with `clear_days` when replacing deleted/moved keys).
- **Exponential backoff (`sync_runtime`):** Background syncs respect `next_retry_at_ms` and HTTP `Retry-After` headers (e.g. `429` on D1 daily limits). Clients refuse to clear `sync_dirty` unless the Worker returns `{ ok: true, version: 2 }`.
- **Versioned caching:** `GET /api/stats/dashboard` consolidates summary, agents, projects, models, and tools into one request (lazy-loading `/api/stats/sessions` only when the Sessions tab is active). All `/api/stats/*` routes cache responses in Cloudflare Cache API keyed by `sync_meta.data_version`.
