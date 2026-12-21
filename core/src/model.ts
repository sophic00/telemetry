export interface NormalizedModelInfo {
  provider: string;
  modelId: string;
  selectedModel: string;
  thinkingLevel: string | null;
}

const THINKING_SUFFIX_RE = /-(off|minimal|low|medium|high|xhigh)$/i;

export function inferProvider(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.startsWith("claude-")) return "anthropic";
  if (lower.startsWith("gemini-")) return "google";
  if (
    lower.startsWith("gpt-") ||
    lower.startsWith("o1-") ||
    lower.startsWith("o3-") ||
    lower.startsWith("o4-")
  ) {
    return "openai";
  }
  if (lower.startsWith("deepseek-")) return "deepseek";
  if (lower.startsWith("glm-")) return "z-ai";
  if (lower.startsWith("kimi-")) return "moonshot";
  return "unknown";
}

/**
 * Normalize model ID, provider, and thinking level across agents.
 * Returns `null` for sentinel placeholder models such as `<synthetic>`.
 */
export function normalizeModelInfo(
  rawModel: string,
  rawProvider?: string | null,
  explicitThinkingLevel?: string | null,
): NormalizedModelInfo | null {
  const trimmed = rawModel.trim();
  if (!trimmed || trimmed === "<synthetic>" || (trimmed.startsWith("<") && trimmed.endsWith(">"))) {
    return null;
  }

  let modelId = trimmed;
  let thinkingLevel = explicitThinkingLevel?.trim() || null;

  if (!thinkingLevel) {
    const match = trimmed.match(THINKING_SUFFIX_RE);
    if (match) {
      thinkingLevel = match[1].toLowerCase();
      modelId = trimmed.slice(0, -match[0].length);
    }
  }

  const cleanProvider = rawProvider?.trim();
  const provider =
    cleanProvider && cleanProvider.toLowerCase() !== "unknown"
      ? cleanProvider
      : inferProvider(modelId);

  return {
    provider,
    modelId,
    selectedModel: trimmed,
    thinkingLevel,
  };
}
