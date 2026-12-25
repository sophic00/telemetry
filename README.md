# Agent Telemetry

Local-first usage tracking for **Pi**, **Claude Code**, **Antigravity** (2.0, IDE, and CLI), **OpenCode**, and **Hermes Agent**, with automatic sync to **Cloudflare D1** (managed SQLite) and a **Cloudflare Workers** stats dashboard.

## Repo Layout

- `core/` — Shared zero-dependency library (`node:sqlite` WAL DB, v3 schema & dirty-entity rollup syncer, config resolution, Git project grouping, midnight run splitting, model normalization, JSONL reader, and local query helpers).
- `extension/` — Pi extension (`~/.pi/agent/extensions/telemetry` symlink, `/telemetry` command, background Cloudflare rollup sync) consuming `core/`.
- `cli/` — `agent-telemetry` CLI (`hook`, `import`, `reprice`, `sync`, `stats`, `install`) powering Claude Code, Antigravity (2.0, IDE, and CLI), OpenCode, Hermes Agent, and Pi session-history import/backfill.
- `adapters/` — Static plugin/hook definitions for Antigravity (`plugin.json`, `hooks.json`), OpenCode (`telemetry.js`), Claude Code (`hooks.example.json`), and Hermes Agent (`hermes/plugin.yaml`, `hermes/__init__.py`).
- `app/` — Cloudflare Worker (`POST /api/ingest` v2 rollups, `GET /api/stats/dashboard` + cached `/api/stats/*`), D1 migrations (`0001_initial.sql`, `0002_add_agent.sql`, `0003_rollups.sql`), and static web dashboard (`app/public/`).

## Quick Setup

### 1. Pi

Symlink `extension/` into Pi's extensions directory:

```bash
ln -s /home/vaibhav/work/telemetry/extension ~/.pi/agent/extensions/telemetry
```

Inside Pi: `/telemetry [today|week|month|agents|projects|models|tools|status|sync]`.

### 2. Claude Code, Antigravity, OpenCode, and Hermes Agent

Run the idempotent installer to wire up `~/.local/bin/agent-telemetry`, Claude Code hooks in `~/.claude/settings.json`, the Antigravity plugin symlink (`~/.gemini/config/plugins/telemetry`, shared by Antigravity 2.0/IDE and Antigravity CLI), the OpenCode v2 plugin (`~/.config/opencode/plugins/telemetry.js`), and the Hermes Agent plugin (`~/.hermes/plugins/agent-telemetry`, enabled via `hermes plugins enable`):

```bash
/home/vaibhav/work/telemetry/cli/bin/agent-telemetry install --all
# or just Hermes Agent:
/home/vaibhav/work/telemetry/cli/bin/agent-telemetry install --hermes
```

The Hermes plugin runs `agent-telemetry import hermes --sync --background` after session lifecycle events, reading `$HERMES_HOME/state.db` (default `~/.hermes/state.db`). Antigravity imports scan both `~/.gemini/antigravity-cli` (Antigravity CLI) and `~/.gemini/antigravity` (Antigravity 2.0/IDE); live hooks resolve the matching data root from the hook transcript path. Backfill existing Hermes sessions manually with:

```bash
/home/vaibhav/work/telemetry/cli/bin/agent-telemetry import hermes --sync
```

Common CLI commands:

```bash
agent-telemetry stats today
agent-telemetry stats agents
agent-telemetry import pi --sync
agent-telemetry import hermes --sync
agent-telemetry import all --dry-run
agent-telemetry import all --sync
agent-telemetry reprice --dry-run
agent-telemetry reprice --sync
agent-telemetry sync --resync-sessions
```

Pi import scans `~/.pi/agent/sessions` recursively, including `pi-swarm` daemon parents and `children/*.jsonl` subagent transcripts. Re-running `import pi` (or `import all`) incrementally refreshes sessions that were backfilled (e.g. still-running swarms) without touching live-recorded sessions; pass `--no-refresh` to skip refreshes.

### Configuration

Config lookup order:
1. `AGENT_TELEMETRY_CONFIG`
2. `~/.config/agent-telemetry/config.json` (if present)
3. `~/.pi/agent/telemetry.json` (respecting `PI_CODING_AGENT_DIR`)

```json
{
  "enabled": true,
  "syncEnabled": true,
  "syncUrl": "https://stats.sophic.dev",
  "syncToken": "replace-with-your-ingest-token"
}
```

All four agents share the same SQLite database and `machine_id` (existing `~/.pi/agent/telemetry.sqlite` is reused automatically when present; otherwise `~/.local/share/agent-telemetry/telemetry.sqlite`).

Environment variable overrides (`AGENT_TELEMETRY_*` take precedence over `PI_TELEMETRY_*`):
- `AGENT_TELEMETRY_ENABLED` / `PI_TELEMETRY_ENABLED`
- `AGENT_TELEMETRY_DB` / `PI_TELEMETRY_DB`
- `AGENT_TELEMETRY_SYNC_URL` / `PI_TELEMETRY_SYNC_URL`
- `AGENT_TELEMETRY_SYNC_TOKEN` / `PI_TELEMETRY_SYNC_TOKEN`
- `AGENT_TELEMETRY_SYNC_ENABLED` / `PI_TELEMETRY_SYNC_ENABLED`
- `AGENT_TELEMETRY_MACHINE_ID` / `PI_TELEMETRY_MACHINE_ID`

## Cloudflare Worker + D1

### Local Development

```bash
cd app
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

Open `http://127.0.0.1:8787` to view the dashboard.

### Upgrading Production D1 to Rollups (v3)

Apply the migration and deploy the Worker before running a full rollup resync:

```bash
cd app
npm run db:migrate:remote
npm run deploy
agent-telemetry sync --resync-all
```

## Tests

```bash
cd core && npm run typecheck
cd ../extension && npm test
cd ../cli && npm run typecheck && npm test
cd ../app && npm run typecheck && npm test
```
