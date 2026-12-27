# Agent Telemetry

Local-first usage tracking for **Pi**, **Claude Code**, **Antigravity** (2.0, IDE, and CLI), **OpenCode**, and **Hermes Agent**. Events are written to a shared local SQLite database and synced to **Cloudflare D1** for a **Cloudflare Workers** dashboard.

## Repository layout

- `core/`: Shared zero-dependency library for SQLite (`node:sqlite` WAL mode, schema v3, dirty-entity rollup sync), config loading, Git project grouping, midnight run splitting, model normalization, JSONL reading, and local queries.
- `extension/`: Pi extension loaded from `~/.pi/agent/extensions/telemetry`. Adds the `/telemetry` command and background sync.
- `cli/`: `agent-telemetry` CLI (`hook`, `import`, `reprice`, `sync`, `stats`, `install`) for Claude Code, Antigravity, OpenCode, Hermes Agent, and Pi session import.
- `adapters/`: Plugin and hook files for Antigravity, OpenCode, Claude Code, and Hermes Agent.
- `app/`: Cloudflare Worker (`POST /api/ingest`, `GET /api/stats/dashboard`, cached `GET /api/stats/*`), D1 migrations (`0001` through `0004`), and static dashboard (`app/public/`).

## Quick start

Run these commands from the repository root:

```bash
ln -s "$(pwd)/extension" ~/.pi/agent/extensions/telemetry
./cli/bin/agent-telemetry install --all
agent-telemetry stats today
```

## Documentation

Read these guides for full instructions and reference details:

- [docs/setup.md](docs/setup.md): Install adapters for each agent, backfill history, and run common CLI commands.
- [docs/configuration.md](docs/configuration.md): Config file lookup order, JSON options, shared database rules, and environment variables.
- [docs/cloudflare.md](docs/cloudflare.md): Local Worker development, production D1 rollup migration, and test commands.
- [ARCHITECTURE.md](ARCHITECTURE.md): System topology, schema design, adapter mapping, and versioned dashboard caching.
