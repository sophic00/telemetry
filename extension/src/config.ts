import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface TelemetryConfig {
  enabled: boolean;
  dbPath: string;
  machineId: string;
  heartbeatIntervalMs: number;
  syncEnabled: boolean;
  syncUrl: string;
  syncToken: string;
  syncBatchSize: number;
  syncTimeoutMs: number;
}

export function resolveAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) {
    if (envDir === "~") return homedir();
    if (envDir.startsWith("~/")) return join(homedir(), envDir.slice(2));
    return resolve(envDir);
  }
  return join(homedir(), ".pi", "agent");
}

function parseBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "1" || trimmed === "true" || trimmed === "yes" || trimmed === "on") return true;
  if (trimmed === "0" || trimmed === "false" || trimmed === "no" || trimmed === "off") return false;
  return undefined;
}

function resolveOrCreateMachineId(agentDir: string): string {
  const filePath = join(agentDir, "telemetry-machine-id");
  try {
    if (existsSync(filePath)) {
      const existing = readFileSync(filePath, "utf8").trim();
      if (existing) return existing;
    }
    mkdirSync(dirname(filePath), { recursive: true });
    const created = randomUUID();
    writeFileSync(filePath, `${created}\n`, "utf8");
    return created;
  } catch {
    return randomUUID();
  }
}

export function loadConfig(): TelemetryConfig {
  const agentDir = resolveAgentDir();
  const cfgPath = join(agentDir, "telemetry.json");

  let fileCfg: Record<string, unknown> = {};
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fileCfg = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed config file and fall back to defaults/env.
    }
  }

  let enabled = typeof fileCfg.enabled === "boolean" ? fileCfg.enabled : true;
  const envEnabled = parseBoolEnv(process.env.PI_TELEMETRY_ENABLED);
  if (envEnabled !== undefined) enabled = envEnabled;

  let dbPath =
    typeof fileCfg.dbPath === "string" && fileCfg.dbPath.trim()
      ? resolve(fileCfg.dbPath.trim())
      : join(agentDir, "telemetry.sqlite");
  if (process.env.PI_TELEMETRY_DB?.trim()) {
    dbPath = resolve(process.env.PI_TELEMETRY_DB.trim());
  }

  let machineId =
    typeof fileCfg.machineId === "string" && fileCfg.machineId.trim()
      ? fileCfg.machineId.trim()
      : "";
  if (process.env.PI_TELEMETRY_MACHINE_ID?.trim()) {
    machineId = process.env.PI_TELEMETRY_MACHINE_ID.trim();
  }
  if (!machineId) {
    machineId = resolveOrCreateMachineId(agentDir);
  }

  const heartbeatIntervalMs =
    typeof fileCfg.heartbeatIntervalMs === "number" &&
    Number.isFinite(fileCfg.heartbeatIntervalMs) &&
    fileCfg.heartbeatIntervalMs >= 1_000
      ? Math.round(fileCfg.heartbeatIntervalMs)
      : 20_000;

  let syncUrl = typeof fileCfg.syncUrl === "string" ? fileCfg.syncUrl.trim() : "";
  if (process.env.PI_TELEMETRY_SYNC_URL !== undefined) {
    syncUrl = process.env.PI_TELEMETRY_SYNC_URL.trim();
  }

  let syncToken = typeof fileCfg.syncToken === "string" ? fileCfg.syncToken.trim() : "";
  if (process.env.PI_TELEMETRY_SYNC_TOKEN !== undefined) {
    syncToken = process.env.PI_TELEMETRY_SYNC_TOKEN.trim();
  }

  let syncEnabled =
    typeof fileCfg.syncEnabled === "boolean"
      ? fileCfg.syncEnabled
      : Boolean(syncUrl && syncToken);
  const envSyncEnabled = parseBoolEnv(process.env.PI_TELEMETRY_SYNC_ENABLED);
  if (envSyncEnabled !== undefined) {
    syncEnabled = envSyncEnabled;
  }

  const syncBatchSize =
    typeof fileCfg.syncBatchSize === "number" &&
    Number.isFinite(fileCfg.syncBatchSize) &&
    fileCfg.syncBatchSize >= 1 &&
    fileCfg.syncBatchSize <= 500
      ? Math.round(fileCfg.syncBatchSize)
      : 200;

  const syncTimeoutMs =
    typeof fileCfg.syncTimeoutMs === "number" &&
    Number.isFinite(fileCfg.syncTimeoutMs) &&
    fileCfg.syncTimeoutMs >= 500
      ? Math.round(fileCfg.syncTimeoutMs)
      : 4_000;

  return {
    enabled,
    dbPath,
    machineId,
    heartbeatIntervalMs,
    syncEnabled,
    syncUrl,
    syncToken,
    syncBatchSize,
    syncTimeoutMs,
  };
}
