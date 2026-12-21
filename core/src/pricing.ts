import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ModelPriceTier {
  inputTokensAbove: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelPriceRate {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: ModelPriceTier[];
}

export interface EstimatedCost {
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
  costTotal: number;
}

export interface TokenCountsForPricing {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
}

export interface EstimateOptions {
  createdAtMs?: number;
}

/**
 * Fallback API rates (USD per 1M tokens) used only when no entry is found in
 * `models-store.json` or config `pricing` overrides.
 */
const BUILTIN_RATES: Record<string, ModelPriceRate> = {
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-4-argon": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
  "gemini-4-carbon": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
  },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
};

/**
 * Provider-scoped fallback rates (never indexed under bare model IDs so they
 * cannot collide with direct provider rates).
 */
const BUILTIN_PROVIDER_RATES: Record<string, Record<string, ModelPriceRate>> = {
  "opencode-go": {
    "deepseek-v4.1-flash": { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
    "deepseek-v4-pro": { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0 },
    "glm-5.3": { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
    "glm-5.4": { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
    "kimi-k3.1-pro": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
    "mimo-v2.6-pro": { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
    "gpt-6-luna": {
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
      tiers: [{ inputTokensAbove: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }],
    },
  },
};

/**
 * Providers whose models use custom/subscription metering rates and must only
 * match when explicitly queried with that provider prefix (never as bare IDs).
 */
const PROVIDER_SCOPED_ONLY = new Set(["opencode-go"]);
const PROVIDER_PRIORITY = ["google", "anthropic", "openai", "openrouter"];

/**
 * DeepSeek official peak windows applied by OpenCode Go:
 * 01:00–04:00 UTC and 06:00–10:00 UTC, Monday through Friday (2x base rates).
 */
export function isDeepSeekPeakUtc(timestampMs: number): boolean {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return false;
  const dt = new Date(timestampMs);
  const day = dt.getUTCDay(); // 0 = Sun, 1..5 = Mon..Fri, 6 = Sat
  if (day === 0 || day === 6) return false;
  const hour = dt.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

export function getProviderPriceMultiplier(
  provider: string,
  modelId: string,
  createdAtMs?: number,
): number {
  if (createdAtMs === undefined || !Number.isFinite(createdAtMs) || createdAtMs <= 0) {
    return 1;
  }
  const cleanProvider = provider.trim().toLowerCase();
  const cleanModel = modelId.trim().toLowerCase();
  if (
    cleanProvider === "opencode-go" &&
    (cleanModel.startsWith("deepseek-") || cleanModel.startsWith("deepseek/")) &&
    !cleanModel.endsWith("-free") &&
    !cleanModel.endsWith(":free") &&
    !cleanModel.endsWith("-fast")
  ) {
    return isDeepSeekPeakUtc(createdAtMs) ? 2 : 1;
  }
  return 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNonNeg(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function parseRate(raw: unknown): ModelPriceRate | null {
  if (!isRecord(raw)) return null;
  const input = finiteNonNeg(raw.input);
  const output = finiteNonNeg(raw.output);
  const cacheRead = finiteNonNeg(raw.cacheRead);
  const cacheWrite = finiteNonNeg(raw.cacheWrite);
  if (input + output + cacheRead + cacheWrite <= 0) return null;

  let tiers: ModelPriceTier[] | undefined;
  if (Array.isArray(raw.tiers)) {
    const parsedTiers: ModelPriceTier[] = [];
    for (const t of raw.tiers) {
      if (!isRecord(t)) continue;
      if (typeof t.inputTokensAbove !== "number" || !Number.isFinite(t.inputTokensAbove)) continue;
      parsedTiers.push({
        inputTokensAbove: Math.max(0, t.inputTokensAbove),
        input: finiteNonNeg(t.input),
        output: finiteNonNeg(t.output),
        cacheRead: finiteNonNeg(t.cacheRead),
        cacheWrite: finiteNonNeg(t.cacheWrite),
      });
    }
    if (parsedTiers.length > 0) {
      tiers = parsedTiers.sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
    }
  }

  return tiers ? { input, output, cacheRead, cacheWrite, tiers } : { input, output, cacheRead, cacheWrite };
}

function indexKeysForId(rawId: string): string[] {
  const lower = rawId.trim().toLowerCase();
  if (!lower) return [];
  const keys = new Set<string>([lower]);
  const slashIdx = lower.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx + 1 < lower.length) {
    const bare = lower.slice(slashIdx + 1);
    keys.add(bare);
    keys.add(bare.replace(/\./g, "-"));
  } else {
    keys.add(lower.replace(/\./g, "-"));
  }
  return Array.from(keys);
}

function providerScopedKeys(providerName: string, rawId: string): string[] {
  const cleanProvider = providerName.trim().toLowerCase();
  const cleanId = rawId.trim().toLowerCase();
  if (!cleanProvider || !cleanId) return [];
  const keys = new Set<string>([`${cleanProvider}/${cleanId}`]);
  keys.add(`${cleanProvider}/${cleanId.replace(/\./g, "-")}`);
  return Array.from(keys);
}

export class PricingCatalog {
  private readonly rates = new Map<string, ModelPriceRate>();

  constructor(opts: {
    modelsStorePath?: string | null;
    overrides?: Record<string, ModelPriceRate>;
    includeBuiltins?: boolean;
  } = {}) {
    // 1. User overrides take highest priority.
    if (opts.overrides) {
      for (const [key, rawRate] of Object.entries(opts.overrides)) {
        const rate = parseRate(rawRate);
        if (!rate) continue;
        for (const k of indexKeysForId(key)) {
          this.rates.set(k, rate);
        }
      }
    }

    // 2. Load live catalog from models-store.json (authoritative providers first).
    const storePath = opts.modelsStorePath;
    if (storePath && existsSync(storePath)) {
      this.loadModelsStore(storePath);
    }

    // 3. Built-in fallback rates only fill gaps missing from overrides & store.
    if (opts.includeBuiltins !== false) {
      for (const [key, rate] of Object.entries(BUILTIN_RATES)) {
        for (const k of indexKeysForId(key)) {
          if (!this.rates.has(k)) {
            this.rates.set(k, rate);
          }
        }
      }
      for (const [providerName, models] of Object.entries(BUILTIN_PROVIDER_RATES)) {
        for (const [modelId, rate] of Object.entries(models)) {
          for (const k of providerScopedKeys(providerName, modelId)) {
            if (!this.rates.has(k)) {
              this.rates.set(k, rate);
            }
          }
        }
      }
    }
  }

  private loadModelsStore(storePath: string): void {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(storePath, "utf8")) as unknown;
    } catch {
      return;
    }
    if (!isRecord(data)) return;

    const allProviders = Object.keys(data);
    const regularProviders = allProviders.filter((p) => !PROVIDER_SCOPED_ONLY.has(p));
    const scopedProviders = allProviders.filter((p) => PROVIDER_SCOPED_ONLY.has(p)).sort();
    const orderedProviders = [
      ...PROVIDER_PRIORITY.filter((p) => regularProviders.includes(p)),
      ...regularProviders.filter((p) => !PROVIDER_PRIORITY.includes(p)).sort(),
      ...scopedProviders,
    ];

    for (const providerName of orderedProviders) {
      const section = data[providerName];
      if (!isRecord(section) || !Array.isArray(section.models)) continue;
      const scopedOnly = PROVIDER_SCOPED_ONLY.has(providerName);

      for (const entry of section.models) {
        if (!isRecord(entry) || typeof entry.id !== "string") continue;
        const id = entry.id.trim();
        if (!id || id.startsWith("~") || id.includes(":")) continue;

        const rate = parseRate(entry.cost);
        if (!rate) continue;

        if (!scopedOnly) {
          for (const k of indexKeysForId(id)) {
            if (!this.rates.has(k)) {
              this.rates.set(k, rate);
            }
          }
        }
        for (const qualified of providerScopedKeys(providerName, id)) {
          if (!this.rates.has(qualified)) {
            this.rates.set(qualified, rate);
          }
        }
      }
    }
  }

  lookup(provider: string, modelId: string): ModelPriceRate | null {
    const cleanModel = modelId.trim().toLowerCase();
    if (!cleanModel || cleanModel.endsWith("-free") || cleanModel.endsWith(":free")) return null;
    const cleanProvider = provider.trim().toLowerCase();
    const candidates = [
      cleanProvider ? `${cleanProvider}/${cleanModel}` : "",
      cleanProvider ? `${cleanProvider}/${cleanModel.replace(/\./g, "-")}` : "",
      cleanModel,
      cleanModel.replace(/\./g, "-"),
    ];
    for (const key of candidates) {
      if (!key) continue;
      const hit = this.rates.get(key);
      if (hit) return hit;
    }
    return null;
  }

  estimate(
    provider: string,
    modelId: string,
    tokens: TokenCountsForPricing,
    opts?: EstimateOptions,
  ): EstimatedCost | null {
    const inp = Math.max(0, tokens.inputTokens);
    const outp = Math.max(0, tokens.outputTokens);
    const cread = Math.max(0, tokens.cacheReadTokens);
    const cwrite = Math.max(0, tokens.cacheWriteTokens);
    if (inp + outp + cread + cwrite === 0) return null;

    const rate = this.lookup(provider, modelId);
    if (!rate) return null;

    let active: Pick<ModelPriceRate, "input" | "output" | "cacheRead" | "cacheWrite"> = rate;
    if (rate.tiers && rate.tiers.length > 0) {
      const promptTokens = inp + cread + cwrite;
      for (const tier of rate.tiers) {
        if (promptTokens > tier.inputTokensAbove) {
          active = tier;
        }
      }
    }

    const multiplier = getProviderPriceMultiplier(provider, modelId, opts?.createdAtMs);
    const costInput = (inp / 1_000_000) * active.input * multiplier;
    const costOutput = (outp / 1_000_000) * active.output * multiplier;
    const costCacheRead = (cread / 1_000_000) * active.cacheRead * multiplier;
    const rawCw1h = Math.max(0, tokens.cacheWrite1hTokens ?? 0);
    const cw1h = Math.min(cwrite, rawCw1h);
    const cw5m = cwrite - cw1h;
    const cw1hRate = active.input > 0 ? active.input * 2 : active.cacheWrite;
    const costCacheWrite =
      ((cw5m / 1_000_000) * active.cacheWrite + (cw1h / 1_000_000) * cw1hRate) * multiplier;
    const costTotal = costInput + costOutput + costCacheRead + costCacheWrite;
    if (costTotal <= 0) return null;

    return {
      costInput,
      costOutput,
      costCacheRead,
      costCacheWrite,
      costTotal,
    };
  }
}

export function loadPricingCatalog(cfg: {
  modelsStorePath?: string;
  pricingOverrides?: Record<string, ModelPriceRate>;
}): PricingCatalog {
  const defaultStore = join(homedir(), ".pi", "agent", "models-store.json");
  const modelsStorePath =
    cfg.modelsStorePath && existsSync(cfg.modelsStorePath)
      ? cfg.modelsStorePath
      : existsSync(defaultStore)
        ? defaultStore
        : null;
  return new PricingCatalog({
    modelsStorePath,
    overrides: cfg.pricingOverrides,
  });
}
