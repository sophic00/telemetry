# Pi Telemetry

Local-first usage tracking for the [Pi coding agent](https://pi.dev) with automatic sync to **Cloudflare D1** (managed SQLite) and a **Cloudflare Workers** stats dashboard.

## Repo Layout

- `extension/` — Zero-dependency Pi extension (`node:sqlite` in WAL mode, `/telemetry` command, background Cloudflare sync).
- `app/` — Cloudflare Worker (`POST /api/ingest`, `GET /api/stats/*`), D1 migrations (`app/migrations/0001_initial.sql`), and static web dashboard (`app/public/`).

## Pi Extension Setup

Symlink `extension/` into Pi's extensions directory (already linked at `~/.pi/agent/extensions/telemetry`):

```bash
ln -s /home/vaibhav/work/telemetry/extension ~/.pi/agent/extensions/telemetry
```

### Slash Commands inside Pi

- `/telemetry` or `/telemetry today` — Today's prompts, tokens, cache hit %, cost, active agent hours, and tool calls.
- `/telemetry week` / `/telemetry month` — Trailing 7-day or 30-day rollups.
- `/telemetry projects` — Breakdown by Git repository / project.
- `/telemetry models` — Breakdown by physical `(provider, model_id)` across all thinking levels.
- `/telemetry tools` — Per-tool leaf calls, nested `codemode` calls, error rate, blocked calls, and average duration.
- `/telemetry status` — Local SQLite path, row counts, and Cloudflare sync watermark/pending rows.
- `/telemetry sync` — Manually push pending local rows to Cloudflare D1.

### Configuration (`~/.pi/agent/telemetry.json`)

```json
{
  "enabled": true,
  "syncEnabled": true,
  "syncUrl": "https://pi-telemetry.<your-subdomain>.workers.dev",
  "syncToken": "replace-with-your-ingest-token"
}
```

Environment variable overrides (take precedence over `telemetry.json`):
- `PI_TELEMETRY_ENABLED` (`true`/`false`)
- `PI_TELEMETRY_DB` (custom SQLite file path)
- `PI_TELEMETRY_SYNC_URL`
- `PI_TELEMETRY_SYNC_TOKEN`
- `PI_TELEMETRY_SYNC_ENABLED` (`true`/`false`)
- `PI_TELEMETRY_MACHINE_ID`

## Cloudflare Worker + D1 Setup

### Local Development

```bash
cd app
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

Open `http://127.0.0.1:8787` to view the dashboard. To point your local Pi extension at `wrangler dev`, set `"syncUrl": "http://127.0.0.1:8787"` and `"syncToken": "dev-ingest-token"` in `~/.pi/agent/telemetry.json`.

### Deploy to Cloudflare

```bash
cd app
npx wrangler d1 create pi-telemetry-db
# Paste the output database_id into app/wrangler.jsonc under d1_databases[0].database_id
npm run db:migrate:remote
npx wrangler secret put INGEST_TOKEN
# Optional: protect dashboard read endpoints (or front the Worker with Cloudflare Access)
# npx wrangler secret put DASHBOARD_TOKEN
npm run deploy
```

## Tests

```bash
cd extension && npm test
cd ../app && npm test
```
