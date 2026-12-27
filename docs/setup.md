# Agent setup and CLI usage

Install each coding agent adapter so live sessions and historical imports feed the shared SQLite database.

## Pi

Run this command from the repository root to symlink `extension/` into Pi's extensions directory:

```bash
ln -s "$(pwd)/extension" ~/.pi/agent/extensions/telemetry
```

Inside Pi, run `/telemetry` with an optional subcommand (defaults to `today`):

```text
/telemetry [today|week|month|agents|projects|models|tools|status|sync]
```

To backfill existing Pi sessions, run `agent-telemetry import pi --sync`. The importer scans `~/.pi/agent/sessions` recursively, including `pi-swarm` daemon parents and `children/*.jsonl` subagent transcripts. Re-running `import pi` or `import all` refreshes previously backfilled sessions without modifying live-recorded sessions. Pass `--no-refresh` to skip those refreshes.

## Claude Code, Antigravity, OpenCode, and Hermes Agent

Run the idempotent installer from the repository root:

```bash
./cli/bin/agent-telemetry install --all
```

To wire up a single agent, pass `--claude`, `--antigravity`, `--opencode`, or `--hermes`. Running `install` with no flags behaves like `--all`.

The installer configures these paths:

- `~/.local/bin/agent-telemetry`: Symlink to `cli/bin/agent-telemetry`.
- `~/.claude/settings.json`: Merges Claude Code lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PermissionRequest`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SubagentStart`, `SubagentStop`, `Stop`, and `SessionEnd`).
- `~/.gemini/config/plugins/telemetry`: Symlink to `adapters/antigravity`, shared by Antigravity 2.0, IDE, and CLI.
- `~/.config/opencode/plugins/telemetry.js`: Symlink to `adapters/opencode/telemetry.js`.
- `~/.hermes/plugins/agent-telemetry`: Symlink to `adapters/hermes`. When the `hermes` binary is found, the installer runs `hermes plugins enable agent-telemetry --no-allow-tool-override` with `HERMES_ACCEPT_HOOKS=1`.

### Agent data sources

- **Antigravity:** Imports scan `~/.gemini/antigravity-cli` (CLI) and `~/.gemini/antigravity` (2.0 and IDE). Live hooks choose the matching data root from the hook transcript path.
- **Hermes Agent:** The plugin runs `agent-telemetry import hermes --sync --background` on session lifecycle events (`on_session_open`, `on_session_end`, `on_session_finalize`, and `on_session_reset`). The importer reads `$HERMES_HOME/state.db` (default `~/.hermes/state.db`).

Backfill existing Hermes sessions manually with this command:

```bash
./cli/bin/agent-telemetry import hermes --sync
```

## Common CLI commands

Use `agent-telemetry` for local inspection, imports, cost backfills, and manual syncs:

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

Available CLI commands and flags:

- `hook <claude|antigravity> <Event>`: Handles a lifecycle hook payload on stdin.
- `import <pi|claude|antigravity|opencode|hermes|all> [--dry-run] [--force] [--sync] [--background] [--no-refresh]`: Imports session transcripts or databases.
- `reprice [--dry-run] [--sync]`: Backfills API-rate costs on `$0` rows for Antigravity, Claude Code, and OpenCode.
- `sync [--max-batches N] [--resync-sessions] [--resync-all] [--background]`: Pushes dirty rollups to Cloudflare D1.
- `stats [today|week|month|agents|projects|models|tools|status]`: Prints local summaries or sync status (defaults to `today`).
- `install [--claude|--antigravity|--opencode|--hermes|--all]`: Links local hooks and plugins idempotently.
