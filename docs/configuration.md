# Configuration reference

All five agents (Pi, Claude Code, Antigravity, OpenCode, and Hermes Agent) share the configuration loader in `core/src/config.ts`.

## Config file lookup order

The loader picks the first matching config file path:

1. `AGENT_TELEMETRY_CONFIG`
2. `$PI_CODING_AGENT_DIR/telemetry.json` (when `PI_CODING_AGENT_DIR` is set)
3. `~/.config/agent-telemetry/config.json` (if the file exists)
4. `~/.pi/agent/telemetry.json`

## Example JSON config

```json
{
  "enabled": true,
  "syncEnabled": true,
  "syncUrl": "https://stats.sophic.dev",
  "syncToken": "replace-with-your-ingest-token"
}
```

## Config fields

| Key | Default | Notes |
| --- | --- | --- |
| `enabled` | `true` | Enables or disables local recording and sync. |
| `dbPath` | Auto-resolved | Overrides the shared SQLite file path. |
| `machineId` | Auto-generated UUID | Stored in `telemetry-machine-id` when omitted. |
| `heartbeatIntervalMs` | `20000` | Run heartbeat interval in milliseconds (minimum `1000`). |
| `syncEnabled` | `true` when `syncUrl` and `syncToken` are set | Enables background sync to Cloudflare D1. |
| `syncUrl` | `""` | Base URL of the deployed Cloudflare Worker. |
| `syncToken` | `""` | Bearer token matching the Worker `INGEST_TOKEN` secret. |
| `syncBatchSize` | `200` | Dirty entities sent per batch (`1` to `500`). |
| `syncTimeoutMs` | `4000` | HTTP request timeout in milliseconds (minimum `500`). |
| `modelsStorePath` | `$PI_CODING_AGENT_DIR/models-store.json` | Falls back to `~/.pi/agent/models-store.json` if present. |
| `pricing` | `{}` | Optional map of model pricing overrides. |

## Shared database and machine ID

All five agents share one SQLite database and one `machine_id`. The loader resolves `dbPath` in this order:

1. `AGENT_TELEMETRY_DB` or `PI_TELEMETRY_DB`
2. `dbPath` in the active config file
3. `$PI_CODING_AGENT_DIR/telemetry.sqlite` (when `PI_CODING_AGENT_DIR` is set)
4. `~/.pi/agent/telemetry.sqlite` (if `~/.pi/agent/telemetry.sqlite` or `~/.pi/agent/telemetry.json` exists)
5. `~/.local/share/agent-telemetry/telemetry.sqlite`

When `machineId` is not set by env var or config, the loader reads or creates `telemetry-machine-id`. It prefers the Pi agent directory when `PI_CODING_AGENT_DIR` is set or when `~/.config/agent-telemetry/config.json` does not exist and Pi's telemetry database or config exists. Otherwise it uses the active config file directory.

## Environment variables

When both names are set, `AGENT_TELEMETRY_*` overrides `PI_TELEMETRY_*`:

| Primary | Fallback | Overrides |
| --- | --- | --- |
| `AGENT_TELEMETRY_CONFIG` | None | Config file path |
| `AGENT_TELEMETRY_ENABLED` | `PI_TELEMETRY_ENABLED` | `enabled` |
| `AGENT_TELEMETRY_DB` | `PI_TELEMETRY_DB` | `dbPath` |
| `AGENT_TELEMETRY_SYNC_URL` | `PI_TELEMETRY_SYNC_URL` | `syncUrl` |
| `AGENT_TELEMETRY_SYNC_TOKEN` | `PI_TELEMETRY_SYNC_TOKEN` | `syncToken` |
| `AGENT_TELEMETRY_SYNC_ENABLED` | `PI_TELEMETRY_SYNC_ENABLED` | `syncEnabled` |
| `AGENT_TELEMETRY_MACHINE_ID` | `PI_TELEMETRY_MACHINE_ID` | `machineId` |
