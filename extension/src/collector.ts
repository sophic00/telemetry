import { randomUUID } from "node:crypto";
import { loadConfig, type TelemetryConfig } from "./config.ts";
import { TelemetryDb, type LlmCallRow } from "./db.ts";
import type {
  AgentMessage,
  AssistantMessage,
  ExtensionAPI,
  ExtensionContext,
  ToolResultMessage,
  Usage,
  UsageEntry,
  UserMessage,
} from "./pi-types.ts";
import { getProviderPriceMultiplier } from "./pricing.ts";
import { resolveProject } from "./project.ts";
import {
  isPiSubagent,
  normalizePiSessionId,
  resolvePiParentSessionId,
} from "./session-identity.ts";
import { TelemetrySyncer, type FetchLike } from "./sync.ts";
import { splitRunAcrossMidnights, toLocalDate, type PauseInterval } from "./time.ts";

interface BufferedInput {
  source: string;
  deliveryMode: "normal" | "steer" | "followUp";
  charCount: number;
  imageCount: number;
}

interface PendingToolState {
  parentToolCallId: string | null;
  seenInToolCall: boolean;
  executionStarted: boolean;
  startedAtMs: number | null;
}

interface ActiveRunState {
  runId: string;
  startedAtMs: number;
  lastHeartbeatMs: number;
  pauses: PauseInterval[];
  openPauseStartMs: number | null;
  uiPromptDepth: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
}

export interface CollectorOptions {
  loadConfigFn?: () => TelemetryConfig;
  nowFn?: () => number;
  fetchImpl?: FetchLike;
  isPidAliveFn?: (pid: number) => boolean;
}

function countUserMessageStats(msg: UserMessage): { charCount: number; imageCount: number } {
  if (typeof msg.content === "string") {
    return { charCount: msg.content.length, imageCount: 0 };
  }
  if (!Array.isArray(msg.content)) {
    return { charCount: 0, imageCount: 0 };
  }
  let charCount = 0;
  let imageCount = 0;
  for (const part of msg.content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      charCount += part.text.length;
    } else if (part.type === "image") {
      imageCount += 1;
    }
  }
  return { charCount, imageCount };
}

function isUsageLike(value: unknown): value is Usage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.input === "number" && typeof v.output === "number" && typeof v.totalTokens === "number";
}

function buildLlmCallRow(params: {
  id: string;
  machineId: string;
  sessionId: string;
  source: string;
  provider: string;
  modelId: string;
  selectedModel: string | null;
  thinkingLevel: string | null;
  stopReason: string | null;
  usage: Usage;
  durationMs: number | null;
  deduped: number;
  createdAtMs: number;
}): LlmCallRow {
  const cost = params.usage.cost ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  };
  const mult = cost.totalFromProvider
    ? 1
    : getProviderPriceMultiplier(params.provider, params.modelId, params.createdAtMs);
  return {
    id: params.id,
    machine_id: params.machineId,
    session_id: params.sessionId,
    local_date: toLocalDate(params.createdAtMs),
    source: params.source,
    provider: params.provider || "unknown",
    model_id: params.modelId || "unknown",
    selected_model: params.selectedModel,
    thinking_level: params.thinkingLevel,
    stop_reason: params.stopReason,
    input_tokens: Math.max(0, Math.round(params.usage.input ?? 0)),
    // Pi's `output` already includes `reasoning` tokens; never add reasoning on top.
    output_tokens: Math.max(0, Math.round(params.usage.output ?? 0)),
    cache_read_tokens: Math.max(0, Math.round(params.usage.cacheRead ?? 0)),
    cache_write_tokens: Math.max(0, Math.round(params.usage.cacheWrite ?? 0)),
    reasoning_tokens: Math.max(0, Math.round(params.usage.reasoning ?? 0)),
    total_tokens: Math.max(0, Math.round(params.usage.totalTokens ?? 0)),
    cost_input: (Number(cost.input ?? 0) || 0) * mult,
    cost_output: (Number(cost.output ?? 0) || 0) * mult,
    cost_cache_read: (Number(cost.cacheRead ?? 0) || 0) * mult,
    cost_cache_write: (Number(cost.cacheWrite ?? 0) || 0) * mult,
    cost_total: (Number(cost.total ?? 0) || 0) * mult,
    cost_from_provider: cost.totalFromProvider ? 1 : 0,
    duration_ms: params.durationMs,
    deduped: params.deduped,
    created_at_ms: params.createdAtMs,
  };
}

export class TelemetryCollector {
  private readonly loadConfigFn: () => TelemetryConfig;
  private readonly nowFn: () => number;
  private readonly isPidAliveFn?: (pid: number) => boolean;

  private config: TelemetryConfig | null = null;
  private db: TelemetryDb | null = null;
  private readonly syncer: TelemetrySyncer;

  private sessionId: string | null = null;
  private isSubagent = false;
  private parentSessionId: string | null = null;

  private pendingInputs: BufferedInput[] = [];
  private pendingTools = new Map<string, PendingToolState>();
  private syncedUsageEntryIds = new Set<string>();
  private activeRun: ActiveRunState | null = null;

  constructor(options: CollectorOptions = {}) {
    this.loadConfigFn = options.loadConfigFn ?? loadConfig;
    this.nowFn = options.nowFn ?? Date.now;
    this.isPidAliveFn = options.isPidAliveFn;
    this.syncer = new TelemetrySyncer(
      () => this.db,
      () => this.getConfig(),
      options.fetchImpl,
    );
  }

  getConfig(): TelemetryConfig {
    if (!this.config) {
      this.config = this.loadConfigFn();
    }
    return this.config;
  }

  getDb(): TelemetryDb | null {
    return this.db;
  }

  getSyncer(): TelemetrySyncer {
    return this.syncer;
  }

  ensureInitialized(): TelemetryDb | null {
    const cfg = this.getConfig();
    if (!cfg.enabled) return null;
    if (!this.db) {
      this.db = new TelemetryDb(cfg.dbPath);
    }
    return this.db;
  }

  private ensureSession(ctx: ExtensionContext): { db: TelemetryDb; sessionId: string; machineId: string } | null {
    const db = this.ensureInitialized();
    if (!db) return null;
    const cfg = this.getConfig();
    const now = this.nowFn();

    if (this.sessionId) {
      return { db, sessionId: this.sessionId, machineId: cfg.machineId };
    }

    const project = resolveProject(ctx.cwd || ctx.sessionManager.getCwd(), cfg.machineId);
    db.upsertProject({
      id: project.id,
      machine_id: cfg.machineId,
      name: project.name,
      root_path: project.rootPath,
      repo_remote: project.repoRemote,
      created_at_ms: now,
      updated_at_ms: now,
    });

    const header = ctx.sessionManager.getHeader();
    const rawSessionId = ctx.sessionManager.getSessionId() || header?.id || randomUUID();
    const envParentSessionId = process.env.PI_SUBAGENT_PARENT_SESSION?.trim() || null;
    const headerParentSession =
      typeof header?.parentSession === "string" ? header.parentSession.trim() : "";
    const parentSessionId =
      envParentSessionId ||
      (headerParentSession ? resolvePiParentSessionId(headerParentSession) : null);
    const sessionFile = ctx.sessionManager.getSessionFile();
    const isSubagent = isPiSubagent({
      rawSessionId,
      headerParentSession,
      sessionFile,
      envChild: process.env.PI_SUBAGENT_CHILD,
      envParentSession: process.env.PI_SUBAGENT_PARENT_SESSION,
    });
    const isEphemeral = sessionFile ? 0 : 1;
    const sessionId = normalizePiSessionId(rawSessionId, isSubagent ? parentSessionId : null);

    db.upsertSession({
      id: sessionId,
      machine_id: cfg.machineId,
      project_id: project.id,
      agent: "pi",
      mode: ctx.mode,
      git_branch: project.gitBranch,
      session_name: ctx.sessionManager.getSessionName() ?? null,
      is_subagent: isSubagent ? 1 : 0,
      parent_session_id: parentSessionId,
      is_ephemeral: isEphemeral,
      started_at_ms: now,
      ended_at_ms: null,
      updated_at_ms: now,
    });

    this.sessionId = sessionId;
    this.isSubagent = isSubagent;
    this.parentSessionId = parentSessionId;

    return { db, sessionId, machineId: cfg.machineId };
  }

  private finalizeRun(status: "completed" | "aborted" | "interrupted", endedAtMs: number): void {
    if (!this.activeRun || !this.db || !this.sessionId) return;
    const run = this.activeRun;
    this.activeRun = null;

    if (run.heartbeatTimer) {
      clearInterval(run.heartbeatTimer);
      run.heartbeatTimer = null;
    }

    if (run.openPauseStartMs !== null) {
      run.pauses.push({ startMs: run.openPauseStartMs, endMs: endedAtMs });
      run.openPauseStartMs = null;
    }

    const cfg = this.getConfig();
    const slices = splitRunAcrossMidnights(run.startedAtMs, endedAtMs, run.pauses);
    const activeMs = slices.reduce((sum, s) => sum + s.activeMs, 0);
    const uiWaitMs = slices.reduce((sum, s) => sum + s.uiWaitMs, 0);

    this.db.upsertAgentRun({
      id: run.runId,
      machine_id: cfg.machineId,
      session_id: this.sessionId,
      pid: process.pid,
      status,
      started_at_ms: run.startedAtMs,
      ended_at_ms: endedAtMs,
      last_heartbeat_ms: Math.max(run.lastHeartbeatMs, endedAtMs),
      ui_wait_ms: uiWaitMs,
      active_ms: activeMs,
      updated_at_ms: endedAtMs,
    });
    this.db.replaceRunDailySlices(run.runId, cfg.machineId, this.sessionId, slices, endedAtMs);
  }

  private computeLiveRunTotals(nowMs: number): { activeMs: number; uiWaitMs: number } {
    if (!this.activeRun) return { activeMs: 0, uiWaitMs: 0 };
    const pauses = [...this.activeRun.pauses];
    if (this.activeRun.openPauseStartMs !== null) {
      pauses.push({ startMs: this.activeRun.openPauseStartMs, endMs: nowMs });
    }
    const slices = splitRunAcrossMidnights(this.activeRun.startedAtMs, nowMs, pauses);
    return {
      activeMs: slices.reduce((sum, s) => sum + s.activeMs, 0),
      uiWaitMs: slices.reduce((sum, s) => sum + s.uiWaitMs, 0),
    };
  }

  private pulseHeartbeat(): void {
    if (!this.activeRun || !this.db) return;
    const now = this.nowFn();
    this.activeRun.lastHeartbeatMs = Math.max(this.activeRun.lastHeartbeatMs, now);
    const totals = this.computeLiveRunTotals(now);
    this.db.updateRunHeartbeat(
      this.activeRun.runId,
      this.activeRun.lastHeartbeatMs,
      totals.uiWaitMs,
      totals.activeMs,
      now,
    );
  }

  private syncUsageEntries(ctx: ExtensionContext): void {
    if (!this.db || !this.sessionId) return;
    const cfg = this.getConfig();
    const entries = ctx.sessionManager.getEntries();

    for (const entry of entries) {
      if (entry.type !== "usage") continue;
      if (this.syncedUsageEntryIds.has(entry.id)) continue;
      this.syncedUsageEntryIds.add(entry.id);

      const usageEntry = entry as UsageEntry;
      if (!isUsageLike(usageEntry.usage)) continue;

      const parsedTs = Date.parse(usageEntry.timestamp);
      const createdAtMs = Number.isFinite(parsedTs) ? parsedTs : this.nowFn();
      const deduped =
        usageEntry.kind === "subagent" && this.db.hasChildSessionLlmCalls(this.sessionId) ? 1 : 0;

      this.db.insertLlmCall(
        buildLlmCallRow({
          id: `usage:${this.sessionId}:${usageEntry.id}`,
          machineId: cfg.machineId,
          sessionId: this.sessionId,
          source: `usage_entry:${usageEntry.kind || "unknown"}`,
          provider: usageEntry.provider,
          modelId: usageEntry.model,
          selectedModel: null,
          thinkingLevel: null,
          stopReason: null,
          usage: usageEntry.usage,
          durationMs: null,
          deduped,
          createdAtMs,
        }),
      );
    }
  }

  private recordToolResultUsage(
    toolCallId: string,
    usage: Usage,
    ctx: ExtensionContext,
    createdAtMs: number,
  ): void {
    const info = this.ensureSession(ctx);
    if (!info) return;
    info.db.insertLlmCall(
      buildLlmCallRow({
        id: `tool:${info.sessionId}:${toolCallId}`,
        machineId: info.machineId,
        sessionId: info.sessionId,
        source: "tool_result",
        provider: ctx.model?.provider ?? "tool",
        modelId: ctx.model?.id ?? "tool",
        selectedModel: ctx.model?.id ?? null,
        thinkingLevel: ctx.thinkingLevel ?? null,
        stopReason: null,
        usage,
        durationMs: null,
        deduped: 0,
        createdAtMs,
      }),
    );
  }

  attach(pi: ExtensionAPI): void {
    const safe = <TEvent>(
      fn: (event: TEvent, ctx: ExtensionContext) => void,
    ): ((event: TEvent, ctx: ExtensionContext) => void) => {
      return (event, ctx) => {
        try {
          fn(event, ctx);
        } catch {
          // Telemetry must never disrupt Pi execution.
        }
      };
    };

    pi.on(
      "session_start",
      safe((_event, ctx) => {
        const now = this.nowFn();
        if (this.activeRun) {
          this.finalizeRun("interrupted", now);
        }
        if (this.db && this.sessionId) {
          this.db.endSession(this.sessionId, now);
        }

        // Refresh config dynamically in case PI_CODING_AGENT_DIR was set by --agent-dir.
        this.config = this.loadConfigFn();
        this.sessionId = null;
        this.isSubagent = false;
        this.parentSessionId = null;
        this.pendingInputs = [];
        this.pendingTools.clear();
        this.syncedUsageEntryIds.clear();

        const db = this.ensureInitialized();
        if (!db) return;
        const cfg = this.getConfig();
        db.recoverCrashedRuns(cfg.machineId, now, this.isPidAliveFn);
        this.ensureSession(ctx);
        this.syncUsageEntries(ctx);
      }),
    );

    pi.on(
      "session_info_changed",
      safe((event, ctx) => {
        const info = this.ensureSession(ctx);
        if (!info) return;
        info.db.updateSessionName(info.sessionId, event.name ?? null, this.nowFn());
      }),
    );

    pi.on(
      "input",
      safe((event, _ctx) => {
        if (!this.getConfig().enabled) return;
        const trimmed = event.text.trimStart();
        // Slash commands and !/!! bash escapes never enter the user prompt table.
        if (trimmed.startsWith("/") || trimmed.startsWith("!")) {
          return;
        }
        this.pendingInputs.push({
          source: event.source,
          deliveryMode: event.streamingBehavior ?? "normal",
          charCount: event.text.length,
          imageCount: event.images?.length ?? 0,
        });
        if (this.pendingInputs.length > 32) {
          this.pendingInputs.shift();
        }
      }),
    );

    pi.on(
      "message_end",
      safe((event, ctx) => {
        const info = this.ensureSession(ctx);
        if (!info) return;
        this.syncUsageEntries(ctx);
        const now = this.nowFn();
        const msg: AgentMessage = event.message;

        if (msg.role === "user") {
          const userMsg = msg as UserMessage;
          const buffered = this.pendingInputs.shift();
          const fallbackStats = countUserMessageStats(userMsg);
          const createdAtMs = typeof userMsg.timestamp === "number" ? userMsg.timestamp : now;

          info.db.insertPrompt({
            id: randomUUID(),
            machine_id: info.machineId,
            session_id: info.sessionId,
            local_date: toLocalDate(createdAtMs),
            source: buffered?.source ?? "unknown",
            delivery_mode: buffered?.deliveryMode ?? "normal",
            char_count: buffered?.charCount ?? fallbackStats.charCount,
            image_count: buffered?.imageCount ?? fallbackStats.imageCount,
            created_at_ms: createdAtMs,
          });
          return;
        }

        if (msg.role === "assistant") {
          const assistantMsg = msg as AssistantMessage;
          if (!isUsageLike(assistantMsg.usage)) return;
          const createdAtMs = typeof assistantMsg.timestamp === "number" ? assistantMsg.timestamp : now;

          info.db.insertLlmCall(
            buildLlmCallRow({
              id: randomUUID(),
              machineId: info.machineId,
              sessionId: info.sessionId,
              source: "assistant",
              provider: assistantMsg.provider,
              modelId: assistantMsg.responseModel ?? assistantMsg.model,
              selectedModel: ctx.model?.id ?? null,
              thinkingLevel: assistantMsg.thinkingLevel ?? ctx.thinkingLevel ?? null,
              stopReason: assistantMsg.stopReason ?? null,
              usage: assistantMsg.usage,
              durationMs: typeof assistantMsg.durationMs === "number" ? Math.round(assistantMsg.durationMs) : null,
              deduped: 0,
              createdAtMs,
            }),
          );

          if (this.isSubagent && this.parentSessionId) {
            info.db.markParentSubagentUsageDeduped(this.parentSessionId);
          }
          return;
        }

        if (msg.role === "toolResult") {
          const tr = msg as ToolResultMessage;
          if (isUsageLike(tr.usage)) {
            const createdAtMs = typeof tr.timestamp === "number" ? tr.timestamp : now;
            this.recordToolResultUsage(tr.toolCallId, tr.usage, ctx, createdAtMs);
          }
        }
      }),
    );

    pi.on(
      "tool_call",
      safe((event, ctx) => {
        const info = this.ensureSession(ctx);
        if (!info) return;
        const existing = this.pendingTools.get(event.toolCallId);
        this.pendingTools.set(event.toolCallId, {
          parentToolCallId: event.parentToolCallId ?? existing?.parentToolCallId ?? null,
          seenInToolCall: true,
          executionStarted: existing?.executionStarted ?? false,
          startedAtMs: existing?.startedAtMs ?? null,
        });
      }),
    );

    pi.on(
      "tool_execution_start",
      safe((event, ctx) => {
        const info = this.ensureSession(ctx);
        if (!info) return;
        const existing = this.pendingTools.get(event.toolCallId);
        this.pendingTools.set(event.toolCallId, {
          parentToolCallId: event.parentToolCallId ?? existing?.parentToolCallId ?? null,
          seenInToolCall: existing?.seenInToolCall ?? false,
          executionStarted: true,
          startedAtMs: this.nowFn(),
        });
      }),
    );

    pi.on(
      "tool_execution_end",
      safe((event, ctx) => {
        const info = this.ensureSession(ctx);
        if (!info) return;
        const now = this.nowFn();
        const buffered = this.pendingTools.get(event.toolCallId);
        this.pendingTools.delete(event.toolCallId);

        const blocked =
          !buffered?.executionStarted &&
          event.isError &&
          event.durationMs === undefined &&
          Boolean(buffered?.seenInToolCall)
            ? 1
            : 0;

        const durationMs =
          typeof event.durationMs === "number"
            ? Math.max(0, Math.round(event.durationMs))
            : buffered?.startedAtMs != null
              ? Math.max(0, now - buffered.startedAtMs)
              : null;

        info.db.insertToolCall({
          id: `${info.sessionId}:${event.toolCallId}`,
          machine_id: info.machineId,
          session_id: info.sessionId,
          local_date: toLocalDate(now),
          tool_call_id: event.toolCallId,
          parent_tool_call_id: event.parentToolCallId ?? buffered?.parentToolCallId ?? null,
          tool_name: event.toolName,
          duration_ms: durationMs,
          is_error: event.isError ? 1 : 0,
          blocked,
          created_at_ms: now,
        });

        const resultObj =
          event.result && typeof event.result === "object"
            ? (event.result as { usage?: unknown })
            : undefined;
        if (isUsageLike(resultObj?.usage)) {
          this.recordToolResultUsage(event.toolCallId, resultObj.usage, ctx, now);
        }

        this.pulseHeartbeat();
      }),
    );

    pi.on(
      "tool_result",
      safe((event, ctx) => {
        if (isUsageLike(event.usage)) {
          this.recordToolResultUsage(event.toolCallId, event.usage, ctx, this.nowFn());
        }
      }),
    );

    pi.on(
      "session_compact",
      safe((event, ctx) => {
        const info = this.ensureSession(ctx);
        if (!info) return;
        const now = this.nowFn();
        const entry = event.compactionEntry;
        info.db.insertTelemetryEvent({
          id: `compact_evt:${info.sessionId}:${entry.id}`,
          machine_id: info.machineId,
          session_id: info.sessionId,
          local_date: toLocalDate(now),
          event_type: "compaction",
          metadata_json: JSON.stringify({
            reason: event.reason,
            tokensBefore: entry.tokensBefore,
            willRetry: event.willRetry,
            fromExtension: event.fromExtension,
          }),
          created_at_ms: now,
        });

        if (isUsageLike(entry.usage)) {
          const parsedTs = Date.parse(entry.timestamp);
          const createdAtMs = Number.isFinite(parsedTs) ? parsedTs : now;
          info.db.insertLlmCall(
            buildLlmCallRow({
              id: `compact:${info.sessionId}:${entry.id}`,
              machineId: info.machineId,
              sessionId: info.sessionId,
              source: "compaction",
              provider: ctx.model?.provider ?? "unknown",
              modelId: ctx.model?.id ?? "unknown",
              selectedModel: ctx.model?.id ?? null,
              thinkingLevel: ctx.thinkingLevel ?? null,
              stopReason: null,
              usage: entry.usage,
              durationMs: null,
              deduped: 0,
              createdAtMs,
            }),
          );
        }
      }),
    );

    pi.on(
      "session_tree",
      safe((event, ctx) => {
        const info = this.ensureSession(ctx);
        const entry = event.summaryEntry;
        const usage = entry?.usage;
        if (!info || !entry || !isUsageLike(usage)) return;
        const parsedTs = Date.parse(entry.timestamp);
        const createdAtMs = Number.isFinite(parsedTs) ? parsedTs : this.nowFn();
        info.db.insertLlmCall(
          buildLlmCallRow({
            id: `tree:${info.sessionId}:${entry.id}`,
            machineId: info.machineId,
            sessionId: info.sessionId,
            source: "branch_summary",
            provider: ctx.model?.provider ?? "unknown",
            modelId: ctx.model?.id ?? "unknown",
            selectedModel: ctx.model?.id ?? null,
            thinkingLevel: ctx.thinkingLevel ?? null,
            stopReason: null,
            usage,
            durationMs: null,
            deduped: 0,
            createdAtMs,
          }),
        );
      }),
    );

    pi.on(
      "after_provider_response",
      safe((event, ctx) => {
        if (event.status < 400) return;
        const info = this.ensureSession(ctx);
        if (!info) return;
        const now = this.nowFn();
        info.db.insertTelemetryEvent({
          id: randomUUID(),
          machine_id: info.machineId,
          session_id: info.sessionId,
          local_date: toLocalDate(now),
          event_type: "provider_http_error",
          metadata_json: JSON.stringify({ status: event.status }),
          created_at_ms: now,
        });
      }),
    );

    pi.on(
      "agent_start",
      safe((_event, ctx) => {
        const info = this.ensureSession(ctx);
        if (!info) return;
        const now = this.nowFn();
        if (this.activeRun) {
          this.finalizeRun("interrupted", now);
        }

        const runId = randomUUID();
        const cfg = this.getConfig();
        const timer = setInterval(() => {
          try {
            this.pulseHeartbeat();
          } catch {
            // Never throw from timer callback.
          }
        }, cfg.heartbeatIntervalMs);
        timer.unref?.();

        this.activeRun = {
          runId,
          startedAtMs: now,
          lastHeartbeatMs: now,
          pauses: [],
          openPauseStartMs: null,
          uiPromptDepth: 0,
          heartbeatTimer: timer,
        };

        info.db.upsertAgentRun({
          id: runId,
          machine_id: info.machineId,
          session_id: info.sessionId,
          pid: process.pid,
          status: "running",
          started_at_ms: now,
          ended_at_ms: null,
          last_heartbeat_ms: now,
          ui_wait_ms: 0,
          active_ms: 0,
          updated_at_ms: now,
        });
      }),
    );

    pi.on(
      "ui_prompt_start",
      safe((_event, _ctx) => {
        if (!this.activeRun) return;
        this.activeRun.uiPromptDepth += 1;
        if (this.activeRun.uiPromptDepth === 1) {
          this.activeRun.openPauseStartMs = this.nowFn();
        }
      }),
    );

    pi.on(
      "ui_prompt_end",
      safe((_event, _ctx) => {
        if (!this.activeRun) return;
        if (this.activeRun.uiPromptDepth <= 0) return;
        this.activeRun.uiPromptDepth -= 1;
        if (this.activeRun.uiPromptDepth === 0 && this.activeRun.openPauseStartMs !== null) {
          const endMs = this.nowFn();
          this.activeRun.pauses.push({ startMs: this.activeRun.openPauseStartMs, endMs });
          this.activeRun.openPauseStartMs = null;
        }
      }),
    );

    pi.on(
      "turn_end",
      safe((_event, ctx) => {
        const info = this.ensureSession(ctx);
        if (!info) return;
        this.pulseHeartbeat();
        this.syncUsageEntries(ctx);
      }),
    );

    pi.on(
      "agent_settled",
      safe((event, ctx) => {
        const info = this.ensureSession(ctx);
        if (!info) return;
        const now = this.nowFn();
        this.syncUsageEntries(ctx);
        this.finalizeRun(event.aborted ? "aborted" : "completed", now);
        void this.syncer.syncNow(10, { respectBackoff: true }).catch(() => {});
      }),
    );

    pi.on("session_shutdown", async (_event, ctx) => {
      try {
        const now = this.nowFn();
        if (this.db && this.sessionId) {
          this.syncUsageEntries(ctx);
          this.finalizeRun("interrupted", now);
          this.db.endSession(this.sessionId, now);
          await this.syncer.syncNow(10, { respectBackoff: true });
        }
      } catch {
        // Never fail Pi shutdown.
      } finally {
        try {
          this.db?.close();
        } catch {
          // Ignore close errors.
        }
        this.db = null;
        this.sessionId = null;
        this.activeRun = null;
      }
    });
  }
}
