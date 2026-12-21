# Agent Telemetry — Architecture

A **local-first, LLM-invisible** multi-agent telemetry system supporting **Pi**, **Claude Code**, **Antigravity**, and **OpenCode**, paired with a **Cloudflare Worker + D1 (SQLite)** ingest API and stats web dashboard.

## Design Principles

- **Shared zero-dependency core (`core/`):** Node's built-in `node:sqlite` (`WAL` mode + `busy_timeout = 5000`), forward-only migrations (v1 -> v2 adds `sessions.agent`), FK-safe batched D1 sync, and Git repo root grouping.
- **Cloudflare D1 sync:** Identical relational schema in Cloudflare D1 (`app/migrations/0001_initial.sql` + `0002_add_agent.sql`) using namespaced deterministic/UUID `TEXT` primary keys (`pi` raw IDs, `cc:*`, `ag:*`, `oc:*`) and `updated_at_ms` watermarks so multi-machine syncs and retries are idempotent.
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
        AG["Antigravity\n(plugin hooks + transcript + summaries DB)"]
        OC["OpenCode v2\n(session.idle plugin + opencode.db ro)"]
    end

    PI --> CORE["core/\n(schema, db, project, time, model, sync)"]
    CC --> CLI["cli/ (agent-telemetry)"]
    AG --> CLI
    OC --> CLI
    CLI --> CORE

    CORE -->|"WAL + busy_timeout"| DB[("telemetry.sqlite\nShared Local Fact Tables")]
    DB -->|"Predefined SQL"| CMD["/telemetry & agent-telemetry stats"]
    DB -.->|"FK-ordered HTTPS batch sync\n(Bearer INGEST_TOKEN)"| WORKER["Cloudflare Worker\nPOST /api/ingest & GET /api/stats/*"]
    WORKER --> D1[("Cloudflare D1\nManaged SQLite")]
    WORKER --> UI["Workers Static Assets\nMulti-Agent Dashboard"]
```

---

## Agent Adapter Mapping

| Agent | Session Namespace | Live Capture | Historical / Token Source | Key Rules |
|---|---|---|---|---|
| **Pi** | raw UUID | In-process `pi.on(...)` | `extension/src/backfill.ts` | `output` already includes `reasoning`; deduplicates parent `usage_entry:subagent` rows when child `llm_calls` exist. |
| **Claude Code** | `cc:<id>`, `cc:<parent>:sub:<agent>` | `~/.claude/settings.json` command hooks | `~/.claude/projects/*/*.jsonl` (+ `subagents/*.jsonl`) | Deduplicates streaming `assistant` lines by `requestId`; allocates `cost-state` deltas proportionally by weighted tokens; excludes `PermissionRequest` wait intervals from active hours. |
| **Antigravity** | `ag:<conversationId>` | `~/.gemini/config/plugins/telemetry/hooks.json` | `transcript.jsonl` + read-only `conversation_summaries.db` | Strict protojson hook stdout (`{ decision: "allow" }` for `PreToolUse`/`Stop`, `{}` otherwise); strips effort suffix from model IDs (`gemini-4-neon-xhigh` -> `google / gemini-4-neon`, `xhigh`); skips transcript tools when live hook tools exist. |
| **OpenCode** | `oc:<id>` | `~/.config/opencode/plugins/telemetry.js` (`session.idle`) | Read-only `~/.local/share/opencode/opencode.db` | Adds OpenCode's separate `tokens.reasoning` into `output_tokens` and `total_tokens`; tracks `time_updated` cursor incrementally. |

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

Local-only SQLite tables (never synced to D1): `schema_migrations`, `sync_state`, `hook_state`, `importer_cursors`.

---

## FK-Safe Sync Ordering

`TelemetryDb.getPendingSyncBatch(limitPerTable)` drains parent tables (`projects`, then `sessions`, then `agent_runs`) fully whenever a table hits `limitPerTable` before sending child table rows (`agent_run_daily_slices`, `prompts`, `llm_calls`, `tool_calls`, `telemetry_events`). This prevents D1 foreign-key errors during large backfills and multi-agent imports.
