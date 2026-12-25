import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TelemetryConfig } from "../../core/src/config.ts";
import type { TelemetryDb } from "../../core/src/db.ts";
import { normalizeModelInfo } from "../../core/src/model.ts";
import { loadPricingCatalog, type PricingCatalog } from "../../core/src/pricing.ts";
import { resolveProject, type ResolvedProject } from "../../core/src/project.ts";
import { splitRunAcrossMidnights, toLocalDate } from "../../core/src/time.ts";

export interface HermesImportStats {
  sessionsScanned: number;
  sessionsImported: number;
  promptsInserted: number;
  llmCallsInserted: number;
  toolCallsInserted: number;
  agentRunsUpserted: number;
  skippedUnchanged: number;
  errors: string[];
}

interface HermesSessionRow {
  id: string;
  source: string | null;
  model: string | null;
  started_at: number;
  ended_at: number | null;
  parent_session_id: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cwd: string | null;
  git_branch: string | null;
  billing_provider: string | null;
  estimated_cost_usd: number;
  actual_cost_usd: number | null;
  cost_status: string | null;
  title: string | null;
  message_count: number;
  api_call_count: number;
  last_activity_at: number | null;
}

interface HermesMessageRow {
  id: number;
  role: string;
  content: string | null;
  tool_call_id: string | null;
  tool_calls: string | null;
  tool_name: string | null;
  timestamp: number;
  finish_reason: string | null;
}

interface HermesUsageRow {
  model: string;
  billing_provider: string;
  task: string;
  api_call_count: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  estimated_cost_usd: number;
  actual_cost_usd: number;
  first_seen: number | null;
  last_seen: number | null;
}

interface HermesMessageStat {
  c: number;
  max_id: number;
}

interface HermesUsageStat {
  rows: number;
  calls: number;
  inp: number;
  outp: number;
  cr: number;
  cw: number;
  rt: number;
  est: number;
  act: number;
  max_seen: number;
}

interface HermesPendingPrompt {
  id: string;
  ts: number;
  charCount: number;
  imageCount: number;
}

interface HermesPendingLlmCall {
  id: string;
  ts: number;
  source: string;
  provider: string;
  modelId: string;
  selectedModel: string;
  thinkingLevel: string | null;
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
  costTotal: number;
  costFromProvider: number;
  durationMs: number | null;
}

interface HermesPendingToolCall {
  id: string;
  ts: number;
  toolCallId: string;
  toolName: string;
  durationMs: number | null;
  isError: number;
  blocked: number;
}

interface HermesPendingRun {
  id: string;
  startMs: number;
  endMs: number;
  status: string;
}

const MAX_RUN_GAP_MS = 15 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function tableColumns(ro: DatabaseSync, table: string): Set<string> {
  const rows = ro.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function colExpr(cols: Set<string>, name: string, fallback = "NULL"): string {
  return cols.has(name) ? name : `${fallback} AS ${name}`;
}

function tableExists(ro: DatabaseSync, table: string): boolean {
  const row = ro
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { found?: number } | undefined;
  return Boolean(row?.found);
}

function secToMs(value: unknown, fallback = 0): number {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.round(numeric > 1e12 ? numeric : numeric * 1000);
  }
  if (typeof value === "string") {
    const dateMs = Date.parse(value);
    if (Number.isFinite(dateMs) && dateMs > 0) return dateMs;
  }
  return fallback;
}

function splitEven(total: number, count: number, index: number): number {
  const base = Math.floor(total / count);
  const rem = total - base * count;
  return base + (index < rem ? 1 : 0);
}

function splitCost(total: number, count: number, index: number): number {
  const base = total / count;
  if (index < count - 1) return base;
  return Math.max(0, total - base * (count - 1));
}

function interpolateTimestamps(
  count: number,
  firstMs: number,
  lastMs: number,
): number[] {
  if (count <= 1) return [Math.round(lastMs || firstMs || Date.now())];
  const start = firstMs || lastMs || Date.now();
  const end = Math.max(start, lastMs || start);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(Math.round(start + ((end - start) * i) / (count - 1)));
  }
  return out;
}

function sampleTimestamps(pool: number[], count: number): number[] {
  if (pool.length === 0 || count <= 0) return [];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const idx = count === 1 ? pool.length - 1 : Math.round((i * (pool.length - 1)) / (count - 1));
    out.push(pool[idx]);
  }
  return out;
}

function classifyToolResult(content: string): { isError: number; blocked: number } {
  const trimmed = content.trim();
  const blocked = /\bBlocked:/i.test(trimmed) ? 1 : 0;
  let isError = blocked;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) {
        if (typeof parsed.error === "string" && parsed.error.trim()) isError = 1;
        else if (parsed.error === true || parsed.error === 1) isError = 1;
        if (parsed.success === false) isError = 1;
        if (typeof parsed.exit_code === "number" && parsed.exit_code !== 0) isError = 1;
      }
    } catch {
      // Treat non-JSON results as opaque text.
    }
  }
  return { isError, blocked };
}

function parseToolCalls(raw: string | null): Array<{ id: string; name: string }> {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: Array<{ id: string; name: string }> = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!isRecord(item)) continue;
    const fn = isRecord(item.function) ? item.function : null;
    const name =
      (typeof fn?.name === "string" && fn.name.trim()) ||
      (typeof item.name === "string" && item.name.trim()) ||
      "unknown";
    const id =
      (typeof item.id === "string" && item.id.trim()) ||
      (typeof item.call_id === "string" && item.call_id.trim()) ||
      (typeof item.response_item_id === "string" && item.response_item_id.trim()) ||
      `call-${i}`;
    out.push({ id, name });
  }
  return out;
}

function extractAssistantTimestamps(messages: HermesMessageRow[]): number[] {
  const out: number[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const ts = secToMs(m.timestamp, 0);
    if (ts > 0) out.push(ts);
  }
  return out;
}

function reconstructRuns(
  sessionId: string,
  messages: HermesMessageRow[],
  fallbackStartMs: number,
  fallbackEndMs: number,
): HermesPendingRun[] {
  const runs: Array<{ startMs: number; endMs: number }> = [];
  let curStart: number | null = null;
  let curEnd: number | null = null;

  const flush = () => {
    if (curStart !== null && curEnd !== null) {
      runs.push({ startMs: curStart, endMs: Math.max(curStart, curEnd) });
    }
    curStart = null;
    curEnd = null;
  };

  for (const m of messages) {
    const ts = secToMs(m.timestamp, 0);
    if (ts <= 0) continue;
    if (m.role === "user") {
      flush();
      curStart = ts;
      curEnd = ts;
      continue;
    }
    if (m.role !== "assistant" && m.role !== "tool") continue;
    if (curStart === null) {
      curStart = ts;
      curEnd = ts;
      continue;
    }
    if (curEnd !== null && ts > curEnd + MAX_RUN_GAP_MS) {
      flush();
      curStart = ts;
      curEnd = ts;
      continue;
    }
    curEnd = Math.max(curEnd ?? ts, ts);
  }
  flush();

  if (runs.length === 0 && fallbackEndMs > fallbackStartMs) {
    runs.push({ startMs: fallbackStartMs, endMs: fallbackEndMs });
  }

  return runs.map((r, idx) => ({
    id: `hermes:run:${sessionId}:${idx}`,
    startMs: r.startMs,
    endMs: r.endMs,
    status: "completed",
  }));
}

function usageRowFromSession(s: HermesSessionRow): HermesUsageRow | null {
  const calls = Math.max(0, Math.round(num(s.api_call_count)));
  const inputTokens = Math.max(0, Math.round(num(s.input_tokens)));
  const outputTokens = Math.max(0, Math.round(num(s.output_tokens)));
  const cacheRead = Math.max(0, Math.round(num(s.cache_read_tokens)));
  const cacheWrite = Math.max(0, Math.round(num(s.cache_write_tokens)));
  const reasoning = Math.max(0, Math.round(num(s.reasoning_tokens)));
  if (calls <= 0 && inputTokens + outputTokens + cacheRead + cacheWrite <= 0) return null;
  return {
    model: s.model ?? "",
    billing_provider: s.billing_provider ?? "",
    task: "",
    api_call_count: calls || 1,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    reasoning_tokens: reasoning,
    estimated_cost_usd: num(s.estimated_cost_usd),
    actual_cost_usd: num(s.actual_cost_usd),
    first_seen: s.started_at,
    last_seen: s.last_activity_at ?? s.ended_at ?? s.started_at,
  };
}

function buildLlmCallRows(params: {
  session: HermesSessionRow;
  usageRows: HermesUsageRow[];
  assistantTimestamps: number[];
  pricing: PricingCatalog;
}): HermesPendingLlmCall[] {
  const { session, usageRows, assistantTimestamps, pricing } = params;
  const out: HermesPendingLlmCall[] = [];
  const sessionStartMs = secToMs(session.started_at, Date.now());
  const sessionEndMs = secToMs(session.ended_at ?? session.last_activity_at, sessionStartMs);

  for (const u of usageRows) {
    const modelRaw = (u.model || session.model || "").trim();
    const providerRaw = (u.billing_provider || session.billing_provider || "").trim();
    const norm = normalizeModelInfo(modelRaw, providerRaw || null);
    if (!norm) continue;
    const callCount = Math.max(1, Math.round(num(u.api_call_count) || 1));
    const firstMs = secToMs(u.first_seen, 0);
    const lastMs = secToMs(u.last_seen, 0);
    const isMain = !u.task || !u.task.trim();

    const timestamps =
      isMain && assistantTimestamps.length > 0
        ? sampleTimestamps(assistantTimestamps, callCount)
        : interpolateTimestamps(
            callCount,
            firstMs || sessionStartMs,
            lastMs || sessionEndMs || sessionStartMs,
          );

    const inputTotal = Math.max(0, Math.round(num(u.input_tokens)));
    const outputTotal = Math.max(0, Math.round(num(u.output_tokens)));
    const cacheReadTotal = Math.max(0, Math.round(num(u.cache_read_tokens)));
    const cacheWriteTotal = Math.max(0, Math.round(num(u.cache_write_tokens)));
    const reasoningTotal = Math.max(0, Math.round(num(u.reasoning_tokens)));
    const actualCost = num(u.actual_cost_usd);
    const estimatedCost = num(u.estimated_cost_usd);
    const reportedTotalCost = actualCost > 0 ? actualCost : Math.max(0, estimatedCost);
    const costFromProvider = actualCost > 0 ? 1 : 0;
    const source = u.task && u.task.trim() ? `hermes:${u.task.trim()}` : "assistant";

    for (let i = 0; i < callCount; i++) {
      const inputTokens = splitEven(inputTotal, callCount, i);
      const outputTokens = splitEven(outputTotal, callCount, i);
      const cacheReadTokens = splitEven(cacheReadTotal, callCount, i);
      const cacheWriteTokens = splitEven(cacheWriteTotal, callCount, i);
      const reasoningTokens = splitEven(reasoningTotal, callCount, i);
      const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
      const ts = timestamps[i] ?? sessionStartMs;
      const est = pricing.estimate(
        norm.provider,
        norm.modelId,
        {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        },
        { createdAtMs: ts },
      );
      let costInput = est?.costInput ?? 0;
      let costOutput = est?.costOutput ?? 0;
      let costCacheRead = est?.costCacheRead ?? 0;
      let costCacheWrite = est?.costCacheWrite ?? 0;
      let costTotal = est?.costTotal ?? 0;

      if (reportedTotalCost > 0) {
        const callCost = splitCost(reportedTotalCost, callCount, i);
        if (est && est.costTotal > 0) {
          const scale = callCost / est.costTotal;
          costInput *= scale;
          costOutput *= scale;
          costCacheRead *= scale;
          costCacheWrite *= scale;
          costTotal = callCost;
        } else {
          costInput = callCost;
          costOutput = 0;
          costCacheRead = 0;
          costCacheWrite = 0;
          costTotal = callCost;
        }
      }

      out.push({
        id: `hermes:llm:${session.id}:${u.task || "main"}:${norm.provider}:${norm.modelId}:${i}`,
        ts,
        source,
        provider: norm.provider,
        modelId: norm.modelId,
        selectedModel: norm.selectedModel,
        thinkingLevel: norm.thinkingLevel,
        stopReason: null,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        totalTokens,
        costInput,
        costOutput,
        costCacheRead,
        costCacheWrite,
        costTotal,
        costFromProvider,
        durationMs: null,
      });
    }
  }

  return out;
}

function buildSessionRows(params: {
  session: HermesSessionRow;
  messages: HermesMessageRow[];
  usageRows: HermesUsageRow[];
  pricing: PricingCatalog;
}): {
  prompts: HermesPendingPrompt[];
  llmCalls: HermesPendingLlmCall[];
  toolCalls: HermesPendingToolCall[];
  runs: HermesPendingRun[];
} {
  const { session, messages, usageRows, pricing } = params;
  const prompts: HermesPendingPrompt[] = [];
  const toolCalls: HermesPendingToolCall[] = [];
  const toolResults = new Map<string, { ts: number; content: string }>();

  for (const m of messages) {
    if (m.role !== "tool") continue;
    const callId = (m.tool_call_id ?? "").trim();
    if (!callId) continue;
    const result = {
      ts: secToMs(m.timestamp, 0),
      content: m.content ?? "",
    };
    if (!toolResults.has(callId)) toolResults.set(callId, result);
  }

  for (const m of messages) {
    const ts = secToMs(m.timestamp, 0) || secToMs(session.started_at, Date.now());
    if (m.role === "user") {
      const content = m.content ?? "";
      if (!content) continue;
      prompts.push({
        id: `hermes:prompt:${session.id}:${m.id}`,
        ts,
        charCount: content.length,
        imageCount: 0,
      });
      continue;
    }
    if (m.role !== "assistant") continue;
    const calls = parseToolCalls(m.tool_calls);
    for (const call of calls) {
      const result = toolResults.get(call.id) ?? null;
      const durationMs =
        result && result.ts >= ts ? Math.max(0, Math.round(result.ts - ts)) : null;
      const kind = result ? classifyToolResult(result.content) : { isError: 0, blocked: 0 };
      toolCalls.push({
        id: `hermes:tool:${session.id}:${call.id}`,
        ts,
        toolCallId: call.id,
        toolName: call.name,
        durationMs,
        isError: kind.isError,
        blocked: kind.blocked,
      });
    }
  }

  const assistantTimestamps = extractAssistantTimestamps(messages);
  const llmCalls = buildLlmCallRows({ session, usageRows, assistantTimestamps, pricing });
  const fallbackStart = secToMs(session.started_at, Date.now());
  const fallbackEnd = secToMs(session.ended_at ?? session.last_activity_at, fallbackStart);
  const runs = reconstructRuns(session.id, messages, fallbackStart, fallbackEnd);

  return { prompts, llmCalls, toolCalls, runs };
}

function sessionSignature(
  s: HermesSessionRow,
  msgStat: HermesMessageStat | undefined,
  usageStat: HermesUsageStat | undefined,
): string {
  return JSON.stringify([s, msgStat ?? null, usageStat ?? null]);
}

export function defaultHermesDbPath(): string {
  const hermesHome = process.env.HERMES_HOME?.trim();
  return hermesHome ? join(hermesHome, "state.db") : join(homedir(), ".hermes", "state.db");
}

export async function importHermesSessions(
  db: TelemetryDb | null,
  cfg: TelemetryConfig,
  opts: {
    hermesDbPath?: string;
    dryRun?: boolean;
    force?: boolean;
  } = {},
): Promise<HermesImportStats> {
  const stats: HermesImportStats = {
    sessionsScanned: 0,
    sessionsImported: 0,
    promptsInserted: 0,
    llmCallsInserted: 0,
    toolCallsInserted: 0,
    agentRunsUpserted: 0,
    skippedUnchanged: 0,
    errors: [],
  };
  const hermesDbPath = opts.hermesDbPath ?? defaultHermesDbPath();
  if (!existsSync(hermesDbPath)) return stats;

  let ro: DatabaseSync | null = null;
  try {
    ro = new DatabaseSync(hermesDbPath, { readOnly: true });
    if (!tableExists(ro, "sessions") || !tableExists(ro, "messages")) {
      stats.errors.push("Hermes state.db missing sessions/messages tables");
      return stats;
    }

    const sessionCols = tableColumns(ro, "sessions");
    const messageCols = tableColumns(ro, "messages");
    const hasUsageTable = tableExists(ro, "session_model_usage");
    const usageCols = hasUsageTable ? tableColumns(ro, "session_model_usage") : new Set<string>();
    const hasSummaryCol = messageCols.has("_compressed_summary");

    const sessionSelect = [
      "id",
      colExpr(sessionCols, "source", "'unknown'"),
      colExpr(sessionCols, "model"),
      colExpr(sessionCols, "started_at", "0"),
      colExpr(sessionCols, "ended_at"),
      colExpr(sessionCols, "parent_session_id"),
      colExpr(sessionCols, "input_tokens", "0"),
      colExpr(sessionCols, "output_tokens", "0"),
      colExpr(sessionCols, "cache_read_tokens", "0"),
      colExpr(sessionCols, "cache_write_tokens", "0"),
      colExpr(sessionCols, "reasoning_tokens", "0"),
      colExpr(sessionCols, "cwd"),
      colExpr(sessionCols, "git_branch"),
      colExpr(sessionCols, "billing_provider"),
      colExpr(sessionCols, "estimated_cost_usd", "0"),
      colExpr(sessionCols, "actual_cost_usd"),
      colExpr(sessionCols, "cost_status"),
      colExpr(sessionCols, "title"),
      colExpr(sessionCols, "message_count", "0"),
      colExpr(sessionCols, "api_call_count", "0"),
      colExpr(sessionCols, "last_activity_at", "ended_at"),
    ].join(", ");

    const sessions = ro
      .prepare(`SELECT ${sessionSelect} FROM sessions ORDER BY started_at ASC, id ASC`)
      .all() as unknown as HermesSessionRow[];
    stats.sessionsScanned = sessions.length;
    if (sessions.length === 0) return stats;

    const msgSelectParts = [
      "id",
      "role",
      colExpr(messageCols, "content", "''"),
      colExpr(messageCols, "tool_call_id"),
      colExpr(messageCols, "tool_calls"),
      colExpr(messageCols, "tool_name"),
      colExpr(messageCols, "timestamp", "0"),
      colExpr(messageCols, "finish_reason"),
    ];
    const activeMessageWhere = hasSummaryCol ? "AND COALESCE(_compressed_summary, 0) = 0" : "";
    const selectMessages = ro.prepare(
      `SELECT ${msgSelectParts.join(", ")} FROM messages WHERE session_id = ? ${activeMessageWhere} ORDER BY id ASC`,
    );

    const msgStats = new Map<string, HermesMessageStat>();
    for (const row of ro
      .prepare(
        `SELECT session_id, COUNT(*) AS c, COALESCE(MAX(id), 0) AS max_id
         FROM messages
         WHERE session_id IN (SELECT id FROM sessions) ${activeMessageWhere}
         GROUP BY session_id`,
      )
      .all() as Array<{ session_id: string; c: number; max_id: number }>) {
      msgStats.set(row.session_id, { c: num(row.c), max_id: num(row.max_id) });
    }

    const usageStats = new Map<string, HermesUsageStat>();
    let selectUsage: ReturnType<DatabaseSync["prepare"]> | null = null;
    if (hasUsageTable) {
      const usageSelect = [
        "session_id",
        colExpr(usageCols, "model", "''"),
        colExpr(usageCols, "billing_provider", "''"),
        colExpr(usageCols, "task", "''"),
        colExpr(usageCols, "api_call_count", "0"),
        colExpr(usageCols, "input_tokens", "0"),
        colExpr(usageCols, "output_tokens", "0"),
        colExpr(usageCols, "cache_read_tokens", "0"),
        colExpr(usageCols, "cache_write_tokens", "0"),
        colExpr(usageCols, "reasoning_tokens", "0"),
        colExpr(usageCols, "estimated_cost_usd", "0"),
        colExpr(usageCols, "actual_cost_usd", "0"),
        colExpr(usageCols, "first_seen"),
        colExpr(usageCols, "last_seen"),
      ].join(", ");
      selectUsage = ro.prepare(
        `SELECT ${usageSelect} FROM session_model_usage WHERE session_id = ? ORDER BY first_seen ASC, model ASC, task ASC`,
      );
      for (const row of ro
        .prepare(
          `SELECT session_id,
                  COUNT(*) AS rows,
                  COALESCE(SUM(api_call_count), 0) AS calls,
                  COALESCE(SUM(input_tokens), 0) AS inp,
                  COALESCE(SUM(output_tokens), 0) AS outp,
                  COALESCE(SUM(cache_read_tokens), 0) AS cr,
                  COALESCE(SUM(cache_write_tokens), 0) AS cw,
                  COALESCE(SUM(reasoning_tokens), 0) AS rt,
                  COALESCE(SUM(estimated_cost_usd), 0) AS est,
                  COALESCE(SUM(actual_cost_usd), 0) AS act,
                  COALESCE(MAX(last_seen), 0) AS max_seen
           FROM session_model_usage GROUP BY session_id`,
        )
        .all() as Array<{
        session_id: string;
        rows: number;
        calls: number;
        inp: number;
        outp: number;
        cr: number;
        cw: number;
        rt: number;
        est: number;
        act: number;
        max_seen: number;
      }>) {
        usageStats.set(row.session_id, {
          rows: num(row.rows),
          calls: num(row.calls),
          inp: num(row.inp),
          outp: num(row.outp),
          cr: num(row.cr),
          cw: num(row.cw),
          rt: num(row.rt),
          est: num(row.est),
          act: num(row.act),
          max_seen: num(row.max_seen),
        });
      }
    }

    const pricing = loadPricingCatalog(cfg);
    const projectCache = new Map<string, ResolvedProject>();

    for (const s of sessions) {
      try {
        const cursorKey = `hermes:session:${s.id}`;
        const signature = sessionSignature(s, msgStats.get(s.id), usageStats.get(s.id));
        if (!opts.force && !opts.dryRun) {
          const prev = db?.getImporterCursor<{ signature: string }>(cursorKey);
          if (prev && prev.signature === signature) {
            stats.skippedUnchanged += 1;
            continue;
          }
        }

        const messages = selectMessages.all(s.id) as unknown as HermesMessageRow[];
        let usageRows = selectUsage ? (selectUsage.all(s.id) as unknown as HermesUsageRow[]) : [];
        if (usageRows.length === 0) {
          const fallback = usageRowFromSession(s);
          usageRows = fallback ? [fallback] : [];
        }

        const { prompts, llmCalls, toolCalls, runs } = buildSessionRows({
          session: s,
          messages,
          usageRows,
          pricing,
        });

        if (opts.dryRun || !db) {
          stats.sessionsImported += 1;
          stats.promptsInserted += prompts.length;
          stats.llmCallsInserted += llmCalls.length;
          stats.toolCallsInserted += toolCalls.length;
          stats.agentRunsUpserted += runs.length;
          continue;
        }

        const rawCwd = s.cwd && s.cwd.trim() ? s.cwd.trim() : process.cwd();
        let project = projectCache.get(rawCwd);
        if (!project) {
          project = resolveProject(rawCwd, cfg.machineId);
          projectCache.set(rawCwd, project);
        }
        const sessionId = `hermes:${s.id}`;
        const parentSessionId = s.parent_session_id ? `hermes:${s.parent_session_id}` : null;
        const startedAtMs = secToMs(s.started_at, Date.now());
        const lastMessageMs = messages.reduce((max, m) => Math.max(max, secToMs(m.timestamp, 0)), 0);
        const endedAtMs =
          secToMs(s.ended_at, 0) ||
          secToMs(s.last_activity_at, 0) ||
          lastMessageMs ||
          startedAtMs;
        const updatedAtMs = Math.max(endedAtMs, startedAtMs);

        db.db.exec("BEGIN IMMEDIATE");
        try {
          const dirtyDates = new Set<string>();
          const replaceDates = new Set<string>();

          const collectDelete = (sql: string) => {
            for (const row of db.db.prepare(sql).all(sessionId) as Array<{ local_date: string }>) {
              replaceDates.add(row.local_date);
            }
          };
          collectDelete("DELETE FROM prompts WHERE session_id = ? RETURNING local_date");
          collectDelete("DELETE FROM llm_calls WHERE session_id = ? RETURNING local_date");
          collectDelete("DELETE FROM tool_calls WHERE session_id = ? RETURNING local_date");
          collectDelete("DELETE FROM agent_run_daily_slices WHERE session_id = ? RETURNING local_date");
          db.db.prepare("DELETE FROM agent_runs WHERE session_id = ?").run(sessionId);

          db.upsertProject({
            id: project.id,
            machine_id: cfg.machineId,
            name: project.name,
            root_path: project.rootPath,
            repo_remote: project.repoRemote,
            created_at_ms: startedAtMs,
            updated_at_ms: updatedAtMs,
          });

          db.upsertSession({
            id: sessionId,
            machine_id: cfg.machineId,
            project_id: project.id,
            agent: "hermes",
            mode: s.source && s.source.trim() ? s.source.trim() : "hermes",
            git_branch: s.git_branch && s.git_branch.trim() ? s.git_branch.trim() : project.gitBranch,
            session_name: s.title && s.title.trim() ? s.title.trim() : null,
            is_subagent: parentSessionId ? 1 : 0,
            parent_session_id: parentSessionId,
            is_ephemeral: 0,
            started_at_ms: startedAtMs,
            ended_at_ms: endedAtMs,
            updated_at_ms: updatedAtMs,
          });

          const insertPrompt = db.db.prepare(
            `INSERT OR IGNORE INTO prompts (
               id, machine_id, session_id, local_date, source, delivery_mode,
               char_count, image_count, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const p of prompts) {
            const localDate = toLocalDate(p.ts);
            const info = insertPrompt.run(
              p.id,
              cfg.machineId,
              sessionId,
              localDate,
              "hermes",
              "normal",
              p.charCount,
              p.imageCount,
              p.ts,
            );
            if (info.changes > 0) {
              stats.promptsInserted += 1;
              dirtyDates.add(localDate);
            }
          }

          const insertLlm = db.db.prepare(
            `INSERT OR IGNORE INTO llm_calls (
               id, machine_id, session_id, local_date, source, provider, model_id,
               selected_model, thinking_level, stop_reason,
               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
               reasoning_tokens, total_tokens,
               cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total,
               cost_from_provider, duration_ms, deduped, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const l of llmCalls) {
            const localDate = toLocalDate(l.ts);
            const info = insertLlm.run(
              l.id,
              cfg.machineId,
              sessionId,
              localDate,
              l.source,
              l.provider,
              l.modelId,
              l.selectedModel,
              l.thinkingLevel,
              l.stopReason,
              l.inputTokens,
              l.outputTokens,
              l.cacheReadTokens,
              l.cacheWriteTokens,
              l.reasoningTokens,
              l.totalTokens,
              l.costInput,
              l.costOutput,
              l.costCacheRead,
              l.costCacheWrite,
              l.costTotal,
              l.costFromProvider,
              l.durationMs,
              0,
              l.ts,
            );
            if (info.changes > 0) {
              stats.llmCallsInserted += 1;
              dirtyDates.add(localDate);
            }
          }

          const insertTool = db.db.prepare(
            `INSERT OR IGNORE INTO tool_calls (
               id, machine_id, session_id, local_date, tool_call_id,
               parent_tool_call_id, tool_name, duration_ms, is_error, blocked, created_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const t of toolCalls) {
            const localDate = toLocalDate(t.ts);
            const info = insertTool.run(
              t.id,
              cfg.machineId,
              sessionId,
              localDate,
              t.toolCallId,
              null,
              t.toolName,
              t.durationMs,
              t.isError,
              t.blocked,
              t.ts,
            );
            if (info.changes > 0) {
              stats.toolCallsInserted += 1;
              dirtyDates.add(localDate);
            }
          }

          const insertSlice = db.db.prepare(
            `INSERT OR REPLACE INTO agent_run_daily_slices (
               run_id, local_date, machine_id, session_id, active_ms, ui_wait_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const r of runs) {
            const slices = splitRunAcrossMidnights(r.startMs, r.endMs);
            const activeMs = slices.reduce((sum, sl) => sum + sl.activeMs, 0);
            db.upsertAgentRun({
              id: r.id,
              machine_id: cfg.machineId,
              session_id: sessionId,
              pid: null,
              status: r.status,
              started_at_ms: r.startMs,
              ended_at_ms: r.endMs,
              last_heartbeat_ms: r.endMs,
              ui_wait_ms: 0,
              active_ms: activeMs,
              updated_at_ms: r.endMs,
            });
            for (const sl of slices) {
              insertSlice.run(
                r.id,
                sl.localDate,
                cfg.machineId,
                sessionId,
                sl.activeMs,
                sl.uiWaitMs,
                r.endMs,
              );
              dirtyDates.add(sl.localDate);
            }
            stats.agentRunsUpserted += 1;
          }

          const nowMs = Date.now();
          for (const d of replaceDates) {
            db.markDirty("day", d, nowMs, true);
          }
          for (const d of dirtyDates) {
            if (!replaceDates.has(d)) {
              db.markDirty("day", d, nowMs, false);
            }
          }
          if (dirtyDates.size > 0 || replaceDates.size > 0) {
            db.markDirty("session", sessionId, nowMs);
          }

          db.db.exec("COMMIT");
        } catch (err) {
          db.db.exec("ROLLBACK");
          throw err;
        }

        db.setImporterCursor(cursorKey, { signature }, Date.now());
        stats.sessionsImported += 1;
      } catch (err) {
        stats.errors.push(
          `${s.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } catch (err) {
    stats.errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    try {
      ro?.close();
    } catch {
      // Ignore close errors.
    }
  }

  return stats;
}
