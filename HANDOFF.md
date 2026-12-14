# Session Handoff — Pi Telemetry & Cloudflare D1 App

Implementation status in `/home/vaibhav/work/telemetry`.

## 1. Implemented Architecture

- **Pi Extension (`extension/`):**
  - Zero-dependency TypeScript extension loaded by Pi via `~/.pi/agent/extensions/telemetry` symlink.
  - Uses built-in `node:sqlite` (`WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`, `foreign_keys = ON`) at `~/.pi/agent/telemetry.sqlite` (respecting `--agent-dir` / `PI_CODING_AGENT_DIR` dynamically).
  - Registers only `pi.on(...)` listeners (all returning `undefined`) and `/telemetry` command (`today`, `week`, `month`, `projects`, `models`, `tools`, `status`, `sync`).
  - Syncs batches in FK-safe order to the Cloudflare Worker `/api/ingest` endpoint on `agent_settled`, `session_shutdown`, and `/telemetry sync`.

- **Cloudflare Worker + D1 + Dashboard (`app/`):**
  - Shared SQLite DDL in `app/migrations/0001_initial.sql` (matching `extension/src/schema.ts`).
  - Worker API in `app/src/`:
    - `GET /api/health`
    - `POST /api/ingest` (Bearer `INGEST_TOKEN` verified with SHA-256 + `crypto.subtle.timingSafeEqual`)
    - `GET /api/stats/{summary,projects,models,tools,sessions}` (optional `DASHBOARD_TOKEN`)
  - Static web dashboard served via Workers Static Assets (`app/public/{index.html,styles.css,app.js}`).

## 2. Locked Behavioral Choices

1. **Project grouping:** Git repo root via `git rev-parse --git-common-dir` / `--show-toplevel` (collapses worktrees and subdirectories; falls back to `cwd`).
2. **UI dialog pauses:** `ui_prompt_start` → `ui_prompt_end` intervals are excluded from active agent hours.
3. **Subagents:** Child Pi processes (`PI_SUBAGENT_CHILD` / `PI_SUBAGENT_PARENT_SESSION`) are tagged `is_subagent = 1` and parent `usage_entry:subagent` rows are automatically marked `deduped = 1` when child `llm_calls` exist.
4. **History backfill:** Excluded from v1 (starts clean from install).

## 3. Verified Checks

- `extension/`: `tsc --noEmit` clean; `npm test` (8/8 tests via `node --test`) passing.
- `app/`: `wrangler types` generated `worker-configuration.d.ts`; `tsc --noEmit` clean; `npm test` (3/3 Vitest + `@cloudflare/vitest-plugin` D1 tests) passing.
- Local D1 migration applied and verified end-to-end against `wrangler dev --port 8787 --local` + `TelemetrySyncer` + `agent-browser` desktop/mobile visual QA.
- Symlinked to `~/.pi/agent/extensions/telemetry` and smoke-tested with `pi --list-models`.

## 4. Next Steps for Live Cloudflare Deployment

Run from `/home/vaibhav/work/telemetry/app`:

```bash
npx wrangler d1 create pi-telemetry-db
# Copy the returned database_id into app/wrangler.jsonc under d1_databases[0].database_id
npm run db:migrate:remote
npx wrangler secret put INGEST_TOKEN
# Optional: protect /api/stats/* with a dashboard token (or put Cloudflare Access in front of the domain)
# npx wrangler secret put DASHBOARD_TOKEN
npm run deploy
```

Then configure `~/.pi/agent/telemetry.json` on each machine:

```json
{
  "syncEnabled": true,
  "syncUrl": "https://pi-telemetry.<your-subdomain>.workers.dev",
  "syncToken": "<same INGEST_TOKEN>"
}
```
