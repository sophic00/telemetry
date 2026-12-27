# Cloudflare Worker and D1

The `app/` package runs the ingest API, the cached stats API, the D1 migrations, and the static dashboard.

## Local development

Install dependencies, copy local secrets, apply local migrations, and start the dev server:

```bash
cd app
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

Open `http://127.0.0.1:8787` to view the dashboard.

## D1 migrations

`app/migrations/` contains four migrations applied in order by `db:migrate:local` and `db:migrate:remote`:

- `0001_initial.sql`: Initial schema.
- `0002_add_agent.sql`: Adds `sessions.agent`.
- `0003_rollups.sql`: Moves D1 to v3 daily rollup tables.
- `0004_sessions_project_agent_idx.sql`: Adds `idx_sessions_project_agent` on `sessions(project_id, agent)`.

## Upgrade production D1 to rollups (v3)

Apply pending remote migrations and deploy the Worker before running a full rollup resync:

```bash
cd app
npm run db:migrate:remote
npm run deploy
agent-telemetry sync --resync-all
```

## Run checks and tests

Run type checks and tests for each package from the repository root:

```bash
cd core && npm run typecheck && npm test
cd ../extension && npm test
cd ../cli && npm run typecheck && npm test
cd ../app && npm run typecheck && npm test
```
