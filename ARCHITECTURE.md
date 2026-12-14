# Pi Telemetry — Architecture

A **local-first, LLM-invisible** Pi extension paired with a **Cloudflare Worker + D1 (SQLite)** ingest API and stats web dashboard.

## Design Principles

- **Local-first SQLite inside Pi:** Uses Node's built-in `node:sqlite` (`WAL` mode + `busy_timeout = 5000`). Zero external runtime dependencies.
- **Cloudflare D1 sync:** An identical SQLite schema runs in Cloudflare D1 (`app/migrations/0001_initial.sql`) using deterministic/UUID `TEXT` primary keys and `updated_at_ms` watermarks so multi-machine syncs and retries are idempotent.
- **100% invisible to the LLM:** Registers zero tools, injects zero prompt text, and writes zero messages into conversation history.
- **Metadata only:** Never stores raw prompt text, model replies, tool arguments, or file contents.
- **Offline-safe & crash-resilient:** Runs write locally first, heartbeat every 20s, recover dead-PID runs on next startup, and sync batches to `/api/ingest` on `agent_settled`, `session_shutdown`, or `/telemetry sync`.

---

## System Topology

```mermaid
flowchart LR
    subgraph Pi["Active Pi Processes (Parallel Safe)"]
        T1["Terminal 1 (Project A)"]
        T2["Terminal 2 (Project A)"]
        SA["Subagent / Print (Project B)"]
    end

    T1 -->|"WAL + busy_timeout"| DB[("~/.pi/agent/telemetry.sqlite\nLocal Raw Fact Tables")]
    T2 -->|"WAL + busy_timeout"| DB
    SA -->|"WAL + busy_timeout"| DB

    DB -->|"Predefined SQL"| CMD["/telemetry inside Pi\ntoday · week · month · projects · models · tools · status · sync"]
    DB -.->|"Non-blocking HTTPS batch sync\n(Bearer INGEST_TOKEN)"| WORKER["Cloudflare Worker\nPOST /api/ingest & GET /api/stats/*"]
    WORKER --> D1[("Cloudflare D1\nManaged SQLite")]
    WORKER --> UI["Workers Static Assets\nStats Dashboard"]
```

---

## Run Lifecycle & Event Capture

```mermaid
flowchart LR
    I["Input\n(filters /cmds & !bash)"] --> AS["agent_start\nStart run timer + 20s heartbeat"]
    AS --> LOOP

    subgraph LOOP["Turn Loop (Repeats)"]
        U["message_end (user)\n+1 Prompt"] --> A["message_end (assistant)\n+Tokens, Cost, Model, Level"]
        A --> TL["tool_execution_end\n+Tool Call (incl. nested codemode)"]
    end

    LOOP -.->|"ui_prompt_start / end"| PAUSE["Pause timer while\nwaiting on human dialog"]
    LOOP -->|"All retries & follow-ups done"| SET["agent_settled\nStop timer · Split midnight · Sync D1"]
```

---

## How Each Metric Works

| Metric | Capture Point | Key Rules |
|---|---|---|
| **Prompts** | `message_end` (`role = "user"`) + `input` metadata | Counts normal, `steer`, and `followUp` prompts. Ignores `/commands`, `!bash`, retries, and compactions. |
| **Tokens & Cost** | `message_end` (`assistant`), `session_compact`, `session_tree`, `toolResult.usage`, `usage` entries | Stores physical `model_id` (`responseModel ?? model`), `selected_model`, and `thinking_level` separately so model totals merge across all effort levels. Never double-counts `reasoning` (already inside `output`). Deduplicates parent `usage_entry:subagent` rows when child subagent `llm_calls` exist. |
| **Tool Calls** | `tool_execution_end` (+ `tool_call` + `tool_execution_start`) | Always fires—even for blocked, aborted, or invalid calls. Tracks `parent_tool_call_id` so nested `codemode` leaf calls are counted without double-counting the outer `codemode` wrapper. |
| **Agent Hours** | `agent_start` → `agent_settled` | Separate row per `(run_id, session_id)` so concurrent sessions sum (`1h + 1h = 2h`). Excludes `ui_prompt_start` → `ui_prompt_end` human dialog wait intervals. Splits across `00:00` local midnight and recovers crashed dead-PID runs from 20s heartbeats. |
| **Future Metrics** | `telemetry_events` + `metadata_json` | Open catch-all table + forward-only `schema_migrations` + D1 SQL migrations. |

---

## Shared SQLite / D1 Schema

| Table | Type | Purpose | Sync / Conflict Rule |
|---|---|---|---|
| `projects` | Dimension | Maps Git repo root (collapsing worktrees & subdirs) or `cwd` to clean project names | Upsert where `excluded.updated_at_ms >= updated_at_ms` |
| `sessions` | Dimension | Logical session (`mode`, `git_branch`, `is_subagent`, `parent_session_id`, `is_ephemeral`) | Upsert where `excluded.updated_at_ms >= updated_at_ms` |
| `prompts` | Fact | One row per confirmed user prompt (`local_date`, `delivery_mode`, `char_count`) | `INSERT OR IGNORE` by `id` |
| `llm_calls` | Fact | Tokens, cost, `provider`, `model_id`, `thinking_level`, `stop_reason`, `deduped` | `INSERT OR IGNORE` by `id` |
| `tool_calls` | Fact | `tool_name`, `parent_tool_call_id`, `duration_ms`, `is_error`, `blocked` | `INSERT OR IGNORE` by `id` |
| `agent_runs` | Fact | Active run span (`started_at_ms`, `ended_at_ms`, `last_heartbeat_ms`, `ui_wait_ms`, `status`) | Upsert where `excluded.updated_at_ms >= updated_at_ms` |
| `agent_run_daily_slices` | Fact | Midnight-split active milliseconds (`(run_id, local_date)` PK) | Upsert where `excluded.updated_at_ms >= updated_at_ms` |
| `telemetry_events` | Catch-all | Generic events (compactions, provider HTTP `>=400` errors, future metrics) | `INSERT OR IGNORE` by `id` |

Local-only SQLite tables (not synced to D1): `schema_migrations`, `sync_state`.
