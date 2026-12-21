import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ModelPriceRate } from "./pricing.ts";

export interface TelemetryConfig {
  enabled: boolean;
  dbPath: string;
  configPath: string;
  machineId: string;
  heartbeatIntervalMs: number;
  syncEnabled: boolean;
  syncUrl: string;
  syncToken: string;
  syncBatchSize: number;
  syncTimeoutMs: number;
  modelsStorePath?: string;
  pricingOverrides?: Record<string, ModelPriceRate>;
}

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return resolve(raw);
}

export function resolveAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) {
    return expandHome(envDir);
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

function getEnv(primary: string, fallback: string): string | undefined {
  if (process.env[primary] !== undefined) return process.env[primary];
  return process.env[fallback];
}

function resolveOrCreateMachineId(configDir: string, preferPiDir: boolean): string {
  const piMachineIdPath = join(resolveAgentDir(), "telemetry-machine-id");
  const primaryPath = join(configDir, "telemetry-machine-id");

  const readFileIfPresent = (p: string): string | null => {
    try {
      if (existsSync(p)) {
        const existing = readFileSync(p, "utf8").trim();
        if (existing) return existing;
      }
    } catch {
      // Ignore read errors.
    }
    return null;
  };

  if (preferPiDir) {
    const existingPi = readFileIfPresent(piMachineIdPath);
    if (existingPi) return existingPi;
    const existingPrimary = readFileIfPresent(primaryPath);
    if (existingPrimary) return existingPrimary;
  } else {
    const existingPrimary = readFileIfPresent(primaryPath);
    if (existingPrimary) return existingPrimary;
    const existingPi = readFileIfPresent(piMachineIdPath);
    if (existingPi) return existingPi;
  }

  const targetPath = preferPiDir ? piMachineIdPath : primaryPath;
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
    const created = randomUUID();
    writeFileSync(targetPath, `${created}\n`, "utf8");
    return created;
  } catch {
    return randomUUID();
  }
}

export function loadConfig(): TelemetryConfig {
  const hasExplicitPiDir = Boolean(process.env.PI_CODING_AGENT_DIR?.trim());
  const piAgentDir = resolveAgentDir();
  const neutralConfigDir = join(homedir(), ".config", "agent-telemetry");
  const neutralConfigPath = join(neutralConfigDir, "config.json");
  const piConfigPath = join(piAgentDir, "telemetry.json");

  let cfgPath: string;
  const envConfig = process.env.AGENT_TELEMETRY_CONFIG?.trim();
  if (envConfig) {
    cfgPath = expandHome(envConfig);
  } else if (hasExplicitPiDir) {
    cfgPath = piConfigPath;
  } else if (existsSync(neutralConfigPath)) {
    cfgPath = neutralConfigPath;
  } else {
    cfgPath = piConfigPath;
  }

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
  const envEnabled = parseBoolEnv(getEnv("AGENT_TELEMETRY_ENABLED", "PI_TELEMETRY_ENABLED"));
  if (envEnabled !== undefined) enabled = envEnabled;

  const piDbPath = join(piAgentDir, "telemetry.sqlite");
  const neutralDbPath = join(homedir(), ".local", "share", "agent-telemetry", "telemetry.sqlite");
  let dbPath: string;
  const envDb = getEnv("AGENT_TELEMETRY_DB", "PI_TELEMETRY_DB")?.trim();
  if (envDb) {
    dbPath = expandHome(envDb);
  } else if (typeof fileCfg.dbPath === "string" && fileCfg.dbPath.trim()) {
    dbPath = expandHome(fileCfg.dbPath.trim());
  } else if (hasExplicitPiDir) {
    dbPath = piDbPath;
  } else if (existsSync(piDbPath) || existsSync(piConfigPath)) {
    dbPath = piDbPath;
  } else {
    dbPath = neutralDbPath;
  }

  let machineId =
    typeof fileCfg.machineId === "string" && fileCfg.machineId.trim()
      ? fileCfg.machineId.trim()
      : "";
  const envMachineId = getEnv("AGENT_TELEMETRY_MACHINE_ID", "PI_TELEMETRY_MACHINE_ID")?.trim();
  if (envMachineId) {
    machineId = envMachineId;
  }
  if (!machineId) {
    const preferPiDir = hasExplicitPiDir || (!existsSync(neutralConfigPath) && (existsSync(piDbPath) || existsSync(piConfigPath)));
    machineId = resolveOrCreateMachineId(dirname(cfgPath), preferPiDir);
  }

  const heartbeatIntervalMs =
    typeof fileCfg.heartbeatIntervalMs === "number" &&
    Number.isFinite(fileCfg.heartbeatIntervalMs) &&
    fileCfg.heartbeatIntervalMs >= 1_000
      ? Math.round(fileCfg.heartbeatIntervalMs)
      : 20_000;

  let syncUrl = typeof fileCfg.syncUrl === "string" ? fileCfg.syncUrl.trim() : "";
  const envSyncUrl = getEnv("AGENT_TELEMETRY_SYNC_URL", "PI_TELEMETRY_SYNC_URL");
  if (envSyncUrl !== undefined) {
    syncUrl = envSyncUrl.trim();
  }

  let syncToken = typeof fileCfg.syncToken === "string" ? fileCfg.syncToken.trim() : "";
  const envSyncToken = getEnv("AGENT_TELEMETRY_SYNC_TOKEN", "PI_TELEMETRY_SYNC_TOKEN");
  if (envSyncToken !== undefined) {
    syncToken = envSyncToken.trim();
  }

  let syncEnabled =
    typeof fileCfg.syncEnabled === "boolean"
      ? fileCfg.syncEnabled
      : Boolean(syncUrl && syncToken);
  const envSyncEnabled = parseBoolEnv(
    getEnv("AGENT_TELEMETRY_SYNC_ENABLED", "PI_TELEMETRY_SYNC_ENABLED"),
  );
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

  const defaultPiStore = join(piAgentDir, "models-store.json");
  const fallbackHomeStore = join(homedir(), ".pi", "agent", "models-store.json");
  const modelsStorePath =
    typeof fileCfg.modelsStorePath === "string" && fileCfg.modelsStorePath.trim()
      ? expandHome(fileCfg.modelsStorePath.trim())
      : existsSync(defaultPiStore)
        ? defaultPiStore
        : existsSync(fallbackHomeStore)
          ? fallbackHomeStore
          : defaultPiStore;

  const pricingOverrides: Record<string, ModelPriceRate> = {};
  if (fileCfg.pricing && typeof fileCfg.pricing === "object" && !Array.isArray(fileCfg.pricing)) {
    for (const [k, v] of Object.entries(fileCfg.pricing as Record<string, unknown>)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        pricingOverrides[k] = v as ModelPriceRate;
      }
    }
  }

  return {
    enabled,
    dbPath,
    configPath: cfgPath,
    machineId,
    heartbeatIntervalMs,
    syncEnabled,
    syncUrl,
    syncToken,
    syncBatchSize,
    syncTimeoutMs,
    modelsStorePath,
    pricingOverrides,
  };
}
