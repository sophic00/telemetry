# Session Handoff — Pi Telemetry Extension

Context handoff for starting implementation in `/home/vaibhav/work/telemetry`.

## 1. Locked Scope (v1)

Build a **minimal Pi extension + SQLite schema** in this repo:
- **In scope:**
  - Passive telemetry collector extension logging raw events to a single local SQLite DB (inside global Pi agent dir).
  - `/telemetry` slash command inside Pi running predefined SQL queries (today, week, month, projects, models, tools, status).
  - Schema prepared for a future **separate** `systemd --user` script that syncs SQLite → DuckDB every 2–3 hours (via append-only `id`s + `updated_at_ms` on mutable tables + `WAL` mode).
- **Out of scope for v1:**
  - No DuckDB dependency or code inside the Pi extension.
  - No CSV/JSON export commands in v1.
  - No external dashboard tools in v1.
- **Hard constraints:**
  - **100% invisible to LLM:** Only `pi.on(...)` listeners (returning `undefined`) and `pi.registerCommand("telemetry", ...)`. Zero `pi.registerTool`, zero `systemPrompt` edits, zero `custom_message` / `sendMessage` entries.
  - **Privacy-first:** Do not store raw prompt bodies, responses, tool args, or file contents.

---

## 2. Verified Environment Facts

- **Pi version:** `1.8.0` (`@earendil-works/pi-coding-agent`)
- **Node:** `v26.14.0`
- **SQLite driver:** Built-in `node:sqlite` (`DatabaseSync`) works directly via Pi's `jiti` extension loader—no `better-sqlite3` or `npm` deps needed.
- **SQLite pragmas required:** `journal_mode = WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`, `foreign_keys = ON`.
- **Resource lifecycle:** Do NOT open DB connections or timers in the default exported factory function (`pi` invokes factories on flags like `--list-models`). Initialize on `session_start`, flush and close cleanly on `session_shutdown`.

---

## 3. Pi Lifecycle Gotchas (Already Verified)

1. **Prompts:**
   - Do not count `input` alone (slash commands bypass it; another handler can return `{ action: "handled" }`; retries never re-fire `input`).
   - Do not rely on `before_agent_start` alone (does not fire for mid-stream `steer` or `followUp`).
   - **Solution:** Buffer `input` metadata (`source`, `streamingBehavior`) in a small FIFO and commit on `message_end` when `message.role === "user"`. Ignore `!`/`!!` (`bashExecution`) and extension `custom` triggers for user prompt counts.
2. **Tokens & Models:**
   - Collect from 4 places:
     1. `message_end` (`role === "assistant"`): has `provider`, `model`, `responseModel`, `thinkingLevel`, `stopReason`, `usage`.
     2. `session_compact` (`compactionEntry.usage`) & `session_tree` (`summaryEntry.usage`).
     3. `tool_execution_end` / `toolResult.usage` (nested model work, e.g., `codemode` classifiers/images).
     4. Unseen `SessionManager` `type: "usage"` entries (e.g., `cache_warm`, `pi.appendUsage`) synced by `entry.id` (`INSERT OR IGNORE`) on `turn_end` / `agent_settled` / `session_shutdown`.
   - **`reasoning` tokens are already included inside `output`** in Pi — store `reasoning_tokens` separately and never add it to `output`.
   - Store `provider`, `model_id`, `selected_model` (virtual/routed model from `ctx.model`), and `thinking_level` in separate columns so `GROUP BY provider, model_id` aggregates across all thinking levels.
3. **Tool Calls & Codemode:**
   - Buffer `tool_execution_start` and `tool_call` (`blocked`) by `toolCallId`, commit on `tool_execution_end` (guaranteed even for blocked, aborted, unknown, or invalid-arg calls).
   - `codemode` scripts invoke inner tools via `ctx.executeTool()`, which emits `tool_execution_start`/`end` with `parentToolCallId` set and `toolCallId = "<parent>/<n>"`. Store `parent_tool_call_id` so leaf calls can be counted cleanly without double-counting the outer `codemode` wrapper.
4. **Agent Hours:**
   - Start at `agent_start`; finalize at **`agent_settled`** (NOT `agent_end`, because retries, overflow compaction, and queued follow-ups continue after `agent_end`) or `session_shutdown`.
   - Use one row per `(run_id, session_id)` so concurrent sessions add independently.
   - Split runs crossing local `00:00` midnight into `agent_run_daily_slices` `(run_id, local_date)`.
   - Run a ~20s active-only heartbeat updating `last_heartbeat_ms` (plus updates on `turn_end` / `tool_execution_end`), and recover dead-PID `'running'` rows on next `session_start`.

---

## 4. Open Decisions to Confirm Before Writing Code

Ask the user to confirm these 4 quick choices at the start of the next session:

1. **Project grouping:** Group by Git repo root (merging subdirs & worktrees, fallback to `cwd`) vs exact `cwd`?
2. **Blocking UI dialogs (`ui_prompt_start` → `ui_prompt_end`):** Exclude human dialog wait time from active agent hours? *(Recommended: yes)*
3. **Subagent processes:** Tag child Pi runs (`is_subagent = 1`) and dedup against parent `appendUsage({ kind: "subagent" })`? *(Recommended: yes)*
4. **Historical backfill:** Include an optional `/telemetry backfill` command for past session JSONL files on disk, or start clean from install time?

---

## 5. Recommended Implementation Order

1. **Project scaffold:** `package.json` (`pi.extensions`), TypeScript config, source layout under `src/`:
   - `db.ts` (SQLite connection, WAL pragmas, migrations, schema + optional views)
   - `project.ts` (repo root / cwd / branch resolver)
   - `time.ts` (`local_date`, midnight splitter)
   - `collector.ts` (Pi event wiring + heartbeat + crash recovery)
   - `queries.ts` (predefined SQL queries for `/telemetry`)
   - `command.ts` (`/telemetry` command + terminal table formatter)
   - `index.ts` (extension entrypoint)
2. **Schema & migrations:** Build v1 tables with `updated_at_ms` on mutable tables (`projects`, `sessions`, `agent_runs`, `agent_run_daily_slices`) and deterministic dedup keys.
3. **Collectors & recovery:** Implement lifecycle hooks, codemode nested tool tracking, usage sync, heartbeat timer, and midnight splitting.
4. **`/telemetry` UI:** Clean summary output for `today`, `week`, `month`, `projects`, `models`, `tools`, `status`.
5. **Tests:** Unit + integration tests (concurrent writes, midnight split, crash heartbeat recovery, virtual model + thinking-level rollup, codemode nested calls, `agent_settled` vs `agent_end`, zero LLM prompt/tool leakage).
6. **Install globally:** Wire into `~/.pi/agent/extensions` (symlink or `settings.json`) and smoke-test in a live `pi` session.
