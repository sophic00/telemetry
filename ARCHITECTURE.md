# Pi Telemetry Extension — Architecture

A lightweight, **LLM-invisible** Pi extension that logs raw session events to a single local SQLite database and answers predefined metrics via `/telemetry`.

## Design Principles

- **Pure SQLite inside Pi:** Uses Node's built-in `node:sqlite` (`WAL` mode + `busy_timeout = 5000`). Zero external dependencies.
- **Raw events only:** Stores atomic facts (prompts, LLM calls, tool calls, active runtime slices). No duplicate pre-aggregated counter tables.
- **100% invisible to the LLM:** Registers zero tools, injects zero prompt text, and writes zero messages into conversation history.
- **Metadata only:** Never stores raw prompt text, model replies, tool arguments, or file contents by default.
- **Analytics-ready:** Schema includes append-only IDs and `updated_at_ms` so a separate `systemd` background job can sync SQLite → DuckDB every 2–3 hours without locking Pi.

---

## System Topology

```mermaid
flowchart LR
    subgraph Pi["Active Pi Processes (Parallel Safe)"]
        T1["Terminal 1 (Project A)"]
        T2["Terminal 2 (Project A)"]
        SA["Subagent / Print (Project B)"]
    end

    T1 -->|"WAL + busy_timeout"| DB[("telemetry.sqlite\nRaw Fact Tables")]
    T2 -->|"WAL + busy_timeout"| DB
    SA -->|"WAL + busy_timeout"| DB

    DB -->|"Predefined SQL"| CMD["/telemetry inside Pi\nDay · Week · Month · Project · Model · Tool"]
    DB -.->|"Read-only snapshot\n(Separate systemd timer, every 2–3h)"| DUCK[("DuckDB\n(Future OLAP)")]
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
    LOOP -->|"All retries & follow-ups done"| SET["agent_settled\nStop timer · Split midnight · Sync usage entries"]
```

---

## How Each Metric Works

| Metric | Capture Point | Key Rules |
|---|---|---|
| **Prompts** | `message_end` (`role = "user"`) + `input` metadata | Counts normal, `steer`, and `followUp` prompts. Ignores `/commands`, `!bash`, retries, and compactions. |
| **Tokens & Cost** | `message_end` (`assistant`), `session_compact`, `session_tree`, `toolResult.usage`, `usage` entries | Stores `model_id` and `thinking_level` separately so model totals merge across all effort levels. Never double-counts `reasoning` (already inside `output`). |
| **Tool Calls** | `tool_execution_end` (+ `tool_call` gate) | Always fires—even for blocked, aborted, or invalid calls. Tracks `parent_tool_call_id` so nested `codemode` calls don't double-count totals. |
| **Agent Hours** | `agent_start` → `agent_settled` | Separate row per session/run so concurrent sessions sum (`1h + 1h = 2h`). Splits across `00:00` local midnight. Recovers crashed runs from 20s heartbeats. |
| **Future Metrics** | `telemetry_events` + `metadata_json` | Open catch-all table + JSON metadata column + forward-only `schema_migrations`. |

---

## SQLite Schema Map

```mermaid
erDiagram
    projects ||--o{ sessions : "groups"
    sessions ||--o{ prompts : "has"
    sessions ||--o{ llm_calls : "spends"
    sessions ||--o{ tool_calls : "executes"
    sessions ||--o{ agent_runs : "runs"
    agent_runs ||--o{ agent_run_daily_slices : "splits at midnight"
    sessions ||--o{ telemetry_events : "logs extra"
```

### Tables

| Table | Type | Purpose | Sync Mode (Future DuckDB) |
|---|---|---|---|
| `schema_migrations` | System | Tracks applied SQL schema versions | Skip / read-only |
| `projects` | Dimension | Maps repo root / `cwd` to clean project names | Upsert by `updated_at_ms` |
| `sessions` | Dimension | Logical session (`mode`, `git_branch`, `is_subagent`, `is_ephemeral`) | Upsert by `updated_at_ms` |
| `prompts` | Fact | One row per confirmed user prompt (`local_date`, `delivery_mode`, `char_count`) | Append-only by `id` |
| `llm_calls` | Fact | Tokens, cost, `provider`, `model_id`, `thinking_level`, `stop_reason`, `ttft_ms` | Append-only by `id` |
| `tool_calls` | Fact | `tool_name`, `parent_tool_call_id`, `duration_ms`, `is_error`, `blocked` | Append-only by `id` |
| `agent_runs` | Fact | Active run span (`started_at_ms`, `ended_at_ms`, `last_heartbeat_ms`, `ui_wait_ms`, `status`) | Upsert by `updated_at_ms` |
| `agent_run_daily_slices` | Fact | Midnight-split active milliseconds (`(run_id, local_date)` PK) | Upsert by `updated_at_ms` |
| `telemetry_events` | Catch-all | Generic events (HTTP `429`/`5xx`, compactions, `/commands`, future metrics) | Append-only by `id` |

---

## Rollup Queries & `/telemetry`

- Queries aggregate directly over `local_date` (local calendar day captured at event time):
  - **Day / Week / Month:** Prompts, Tokens, Cost, Agent Hours
  - **By Project:** Prompts, Tokens, Cost, Agent Hours
  - **By Model:** Tokens & Cost grouped by `(provider, model_id)` across all `thinking_level`s
  - **By Tool:** Per-tool counts, nested `codemode` breakdown, error rate, and grand total
- `/telemetry` prints summary tables directly via Pi's UI without touching LLM context.
