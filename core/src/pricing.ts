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
  "claude-haiku-5-5": { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
};

const SKIP_PROVIDERS = new Set(["opencode-go"]);
const PROVIDER_PRIORITY = ["google", "anthropic", "openai", "openrouter"];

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

    const allProviders = Object.keys(data).filter((p) => !SKIP_PROVIDERS.has(p));
    const orderedProviders = [
      ...PROVIDER_PRIORITY.filter((p) => allProviders.includes(p)),
      ...allProviders.filter((p) => !PROVIDER_PRIORITY.includes(p)).sort(),
    ];

    for (const providerName of orderedProviders) {
      const section = data[providerName];
      if (!isRecord(section) || !Array.isArray(section.models)) continue;

      for (const entry of section.models) {
        if (!isRecord(entry) || typeof entry.id !== "string") continue;
        const id = entry.id.trim();
        if (!id || id.startsWith("~") || id.includes(":")) continue;

        const rate = parseRate(entry.cost);
        if (!rate) continue;

        for (const k of indexKeysForId(id)) {
          if (!this.rates.has(k)) {
            this.rates.set(k, rate);
          }
        }
        const qualified = `${providerName.toLowerCase()}/${id.toLowerCase()}`;
        if (!this.rates.has(qualified)) {
          this.rates.set(qualified, rate);
        }
      }
    }
  }

  lookup(provider: string, modelId: string): ModelPriceRate | null {
    const cleanModel = modelId.trim().toLowerCase();
    if (!cleanModel) return null;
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
      const promptTokens = inp + cread;
      for (const tier of rate.tiers) {
        if (promptTokens > tier.inputTokensAbove) {
          active = tier;
        }
      }
    }

    const costInput = (inp / 1_000_000) * active.input;
    const costOutput = (outp / 1_000_000) * active.output;
    const costCacheRead = (cread / 1_000_000) * active.cacheRead;
    const costCacheWrite = (cwrite / 1_000_000) * active.cacheWrite;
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
