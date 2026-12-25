import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { TelemetryConfig } from "../../core/src/config.ts";
import { TelemetryDb } from "../../core/src/db.ts";
import { normalizeModelInfo } from "../../core/src/model.ts";
import { PricingCatalog } from "../../core/src/pricing.ts";
import { getAgentsBreakdown, getModelsBreakdown, getToolsBreakdown } from "../../core/src/queries.ts";
import { handleAntigravityHook, importAntigravitySessions } from "../src/antigravity.ts";
import { handleClaudeHook, importClaudeSessions, syncClaudeTranscript } from "../src/claude.ts";
import { importHermesSessions } from "../src/hermes.ts";
import { importOpenCodeSessions } from "../src/opencode.ts";

function makeTempDir(prefix = "agent-telemetry-cli-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeConfig(dir: string): TelemetryConfig {
  return {
    enabled: true,
    dbPath: join(dir, "telemetry.sqlite"),
    configPath: join(dir, "config.json"),
    machineId: "test-machine",
    heartbeatIntervalMs: 20_000,
    syncEnabled: false,
    syncUrl: "",
    syncToken: "",
    syncBatchSize: 200,
    syncTimeoutMs: 4_000,
  };
}

function writeJsonl(path: string, rows: unknown[]): void {
  writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

describe("Multi-Agent Adapters", () => {
  it("normalizes model IDs, providers, thinking levels, and sentinel models", () => {
    assert.equal(normalizeModelInfo("<synthetic>"), null);
    assert.deepEqual(normalizeModelInfo("gemini-4-neon-xhigh"), {
      provider: "google",
      modelId: "gemini-4-neon",
      selectedModel: "gemini-4-neon-xhigh",
      thinkingLevel: "xhigh",
    });
    assert.deepEqual(normalizeModelInfo("claude-opus-5-5-medium"), {
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      selectedModel: "claude-opus-5-5-medium",
      thinkingLevel: "medium",
    });
    assert.deepEqual(normalizeModelInfo("claude-opus-5-5", "anthropic", "high"), {
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      selectedModel: "claude-opus-5-5",
      thinkingLevel: "high",
    });
  });

  it("handles Claude Code hooks, PermissionRequest pauses, per-request 1h cache pricing, fork dedupe, and run gap/overlap fixes", async () => {
    const dir = makeTempDir();
    try {
      const cfg = makeConfig(dir);
      const db = new TelemetryDb(cfg.dbPath);
      const projDir = join(dir, "proj-cc");
      const projectsRoot = join(dir, "claude-projects");
      const projBucket = join(projectsRoot, "-tmp-proj-cc");
      const subDir = join(projBucket, "sess-1", "subagents");
      mkdirSync(projDir, { recursive: true });
      mkdirSync(subDir, { recursive: true });

      const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
      const txPath = join(projBucket, "sess-1.jsonl");
      const subTxPath = join(subDir, "agent-abc123.jsonl");
      const forkTxPath = join(projBucket, "sess-fork.jsonl");

      // Initial transcript with duplicate streaming requestId blocks, synthetic model, isMeta, tool_result, and cost-state.
      writeJsonl(txPath, [
        { type: "ai-title", sessionId: "sess-1", aiTitle: "Fix auth bug" },
        { type: "api-request-route", sessionId: "sess-1", provider: "anthropic" },
        {
          type: "user",
          sessionId: "sess-1",
          uuid: "u-meta",
          isMeta: true,
          cwd: projDir,
          timestamp: new Date(t0).toISOString(),
          message: { role: "user", content: "system warmup" },
        },
        {
          type: "user",
          sessionId: "sess-1",
          uuid: "u-real-1",
          isMeta: false,
          cwd: projDir,
          gitBranch: "feat/auth",
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: { role: "user", content: "Fix the bug" },
        },
        {
          type: "assistant",
          sessionId: "sess-1",
          requestId: "req-1",
          perTurnEffort: "high",
          cwd: projDir,
          timestamp: new Date(t0 + 2_000).toISOString(),
          message: {
            id: "msg-1",
            model: "claude-opus-5-5",
            stop_reason: null,
            content: [{ type: "thinking", thinking: "..." }],
            usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        },
        {
          type: "assistant",
          sessionId: "sess-1",
          requestId: "req-1",
          perTurnEffort: "high",
          cwd: projDir,
          timestamp: new Date(t0 + 3_000).toISOString(),
          message: {
            id: "msg-1",
            model: "claude-opus-5-5",
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "tu-1", name: "Bash" }],
            usage: {
              input_tokens: 100,
              output_tokens: 200,
              output_tokens_details: { thinking_tokens: 80 },
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 0,
            },
          },
        },
        {
          type: "assistant",
          sessionId: "sess-1",
          requestId: "req-synth",
          cwd: projDir,
          timestamp: new Date(t0 + 3_500).toISOString(),
          message: {
            id: "msg-s",
            model: "<synthetic>",
            usage: { input_tokens: 999, output_tokens: 999 },
          },
        },
        {
          type: "user",
          sessionId: "sess-1",
          uuid: "u-tool-res",
          cwd: projDir,
          timestamp: new Date(t0 + 4_000).toISOString(),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false, content: "ok" }],
          },
        },
        {
          type: "cost-state",
          sessionId: "sess-1",
          modelUsage: {
            "claude-opus-5-5": { costUSD: 0.4 },
            "claude-sonnet-5-5": { costUSD: 99.0 },
          },
        },
      ]);

      // Subagent using claude-sonnet-5-5 (subagent-only model must be priced via PricingCatalog, not left at $0).
      writeJsonl(subTxPath, [
        {
          type: "user",
          sessionId: "sess-1",
          agentId: "abc123",
          uuid: "su-1",
          cwd: projDir,
          timestamp: new Date(t0 + 5_000).toISOString(),
          message: { role: "user", content: "Research auth" },
        },
        {
          type: "assistant",
          sessionId: "sess-1",
          agentId: "abc123",
          requestId: "sub-req-1",
          cwd: projDir,
          timestamp: new Date(t0 + 6_000).toISOString(),
          message: {
            id: "smsg-1",
            model: "claude-sonnet-5-5",
            stop_reason: "end_turn",
            usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        },
        // 2-hour sleep gap inside subagent must split into a separate run instead of inflating activeMs.
        {
          type: "assistant",
          sessionId: "sess-1",
          agentId: "abc123",
          requestId: "sub-req-2",
          cwd: projDir,
          timestamp: new Date(t0 + 2 * 3_600_000).toISOString(),
          message: {
            id: "smsg-2",
            model: "claude-sonnet-5-5",
            stop_reason: "end_turn",
            usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        },
      ]);

      // Live hooks: active run from t0+1000 to t0+11000 (10s) with 4s PermissionRequest pause -> 6s active.
      await handleClaudeHook("SessionStart", { session_id: "sess-1", cwd: projDir }, db, cfg, t0);
      await handleClaudeHook("UserPromptSubmit", { session_id: "sess-1", cwd: projDir }, db, cfg, t0 + 1_000);
      await handleClaudeHook("PermissionRequest", { session_id: "sess-1", cwd: projDir }, db, cfg, t0 + 3_000);
      await handleClaudeHook(
        "PreToolUse",
        { session_id: "sess-1", cwd: projDir, tool_use_id: "tu-1", tool_name: "Bash" },
        db,
        cfg,
        t0 + 7_000,
      );
      await handleClaudeHook(
        "PostToolUseFailure",
        { session_id: "sess-1", cwd: projDir, tool_use_id: "tu-1", tool_name: "Bash" },
        db,
        cfg,
        t0 + 7_500,
      );
      const stopRes = await handleClaudeHook(
        "Stop",
        { session_id: "sess-1", cwd: projDir, transcript_path: txPath },
        db,
        cfg,
        t0 + 11_000,
      );
      assert.equal(stopRes.shouldBackgroundSync, true);

      // Re-run importer with force=false -> unchanged files skipped, no duplicates.
      const reimport = await importClaudeSessions(db, cfg, { projectsDir: projectsRoot });
      assert.equal(reimport.skippedUnchanged, 2);

      // Append a second API request with split 5m/1h ephemeral cache write and sync again with force=true.
      // Live hook run (6s) and live hook tool (Bash, 500ms, is_error=1) must survive force re-sync.
      writeJsonl(txPath, [
        { type: "ai-title", sessionId: "sess-1", aiTitle: "Fix auth bug" },
        { type: "api-request-route", sessionId: "sess-1", provider: "anthropic" },
        {
          type: "user",
          sessionId: "sess-1",
          uuid: "u-real-1",
          isMeta: false,
          cwd: projDir,
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: { role: "user", content: "Fix the bug" },
        },
        {
          type: "assistant",
          sessionId: "sess-1",
          requestId: "req-1",
          cwd: projDir,
          timestamp: new Date(t0 + 3_000).toISOString(),
          message: {
            id: "msg-1",
            model: "claude-opus-5-5",
            stop_reason: "tool_use",
            usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 },
          },
        },
        {
          type: "assistant",
          sessionId: "sess-1",
          requestId: "req-2",
          cwd: projDir,
          timestamp: new Date(t0 + 15_000).toISOString(),
          message: {
            id: "msg-2",
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            usage: {
              input_tokens: 200,
              output_tokens: 100,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 1500,
              cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 1000 },
            },
          },
        },
      ]);

      await syncClaudeTranscript(db, cfg, txPath, { sessionIdOverride: "sess-1", force: true });

      // Forked session copying u-real-1, req-1, and tu-1, plus adding a new req-3 and overlapping turn_durations with a 2h gap.
      writeJsonl(forkTxPath, [
        {
          type: "user",
          sessionId: "sess-fork",
          uuid: "u-real-1",
          isMeta: false,
          cwd: projDir,
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: { role: "user", content: "Fix the bug" },
        },
        {
          type: "assistant",
          sessionId: "sess-fork",
          requestId: "req-1",
          cwd: projDir,
          timestamp: new Date(t0 + 3_000).toISOString(),
          message: {
            id: "msg-1",
            model: "claude-opus-5-5",
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "tu-1", name: "Bash" }],
            usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 },
          },
        },
        {
          type: "user",
          sessionId: "sess-fork",
          uuid: "u-fork-tr",
          cwd: projDir,
          timestamp: new Date(t0 + 4_000).toISOString(),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false, content: "ok" }],
          },
        },
        {
          type: "assistant",
          sessionId: "sess-fork",
          requestId: "req-3",
          cwd: projDir,
          timestamp: new Date(t0 + 2 * 3_600_000 + 5_000).toISOString(),
          message: {
            id: "msg-3",
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            usage: { input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        },
        // Overlapping turn_duration (30s inside a 2h+ span) -> merged & split on the 2h silent gap.
        {
          type: "system",
          subtype: "turn_duration",
          uuid: "td-short",
          timestamp: new Date(t0 + 33_000).toISOString(),
          durationMs: 30_000,
        },
        {
          type: "system",
          subtype: "turn_duration",
          uuid: "td-giant",
          timestamp: new Date(t0 + 2 * 3_600_000 + 10_000).toISOString(),
          durationMs: 2 * 3_600_000 + 9_000,
        },
      ]);
      await importClaudeSessions(db, cfg, { projectsDir: projectsRoot });

      const agents = getAgentsBreakdown(db);
      assert.equal(agents.length, 1);
      assert.equal(agents[0].agent, "claude-code");
      assert.equal(agents[0].sessions, 3); // main + subagent + fork
      assert.equal(agents[0].prompts, 2); // u-real-1 (deduped across fork) + su-1
      // Active ms: 6s live (4s pause excluded) + 1s subagent (2h gap split) + 8s fork (overlapping merged & split on 2h gap: [1s..4s]=3s + [2h+5s..2h+10s]=5s).
      assert.equal(agents[0].activeMs, 6_000 + 1_000 + 3_000 + 5_000);
      // Cost: req-1 (0.0046) + req-2 (0.0133 w/ 5m+1h cw) + sub-req-1 (0.0003) + req-3 (0.004) = 0.0222
      assert.ok(Math.abs(agents[0].costTotal - 0.0222) < 1e-8, `expected 0.0222, got ${agents[0].costTotal}`);

      const models = getModelsBreakdown(db);
      const opus = models.find((m) => m.modelId === "claude-opus-5-5")!;
      const sonnet = models.find((m) => m.modelId === "claude-sonnet-5-5")!;
      assert.ok(opus && sonnet);
      assert.equal(opus.calls, 3); // req-1 (deduped across fork) + req-2 + req-3
      assert.equal(opus.outputTokens, 300); // 200 + 100 + 0
      assert.equal(sonnet.calls, 2); // sub-req-1 + sub-req-2
      assert.ok(Math.abs(sonnet.costTotal - 0.0003) < 1e-8);

      // Live hook tool row must win over transcript fallback & fork copy (duration=500ms, is_error=1).
      const tools = getToolsBreakdown(db);
      assert.equal(tools.rows.length, 1);
      assert.equal(tools.rows[0].toolName, "Bash");
      assert.equal(tools.rows[0].totalCalls, 1);
      assert.equal(tools.rows[0].errors, 1);
      assert.equal(tools.rows[0].avgDurationMs, 500);

      const req2 = db.db.prepare("SELECT cost_total, cost_from_provider FROM llm_calls WHERE id = ?").get("cc:llm:req:req-2") as {
        cost_total: number;
        cost_from_provider: number;
      };
      assert.equal(req2.cost_from_provider, 0);
      assert.ok(Math.abs(req2.cost_total - 0.0133) < 1e-8, `expected 0.0133 for req-2, got ${req2.cost_total}`);

      // Dirty tracking must mark only the affected day (2026-12-20) and sessions, not unrelated dates.
      const dirtyDays = (db.db.prepare("SELECT entity_key FROM sync_dirty WHERE kind = 'day'").all() as Array<{ entity_key: string }>).map((r) => r.entity_key);
      assert.deepEqual(dirtyDays, ["2026-12-20"]);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles Antigravity strict protojson stdout, model normalization, summaries DB, and no tool double-counting", async () => {
    const dir = makeTempDir();
    try {
      const cfg = makeConfig(dir);
      const db = new TelemetryDb(cfg.dbPath);
      const projDir = join(dir, "ag-proj");
      const agRoot = join(dir, "antigravity");
      const logsDir1 = join(agRoot, "brain", "conv-live", ".system_generated", "logs");
      const logsDir2 = join(agRoot, "brain", "conv-hist", ".system_generated", "logs");
      const logsDir3 = join(agRoot, "brain", "conv-dup", ".system_generated", "logs");
      mkdirSync(projDir, { recursive: true });
      mkdirSync(logsDir1, { recursive: true });
      mkdirSync(logsDir2, { recursive: true });
      mkdirSync(logsDir3, { recursive: true });

      const summariesPath = join(agRoot, "conversation_summaries.db");
      const sumDb = new DatabaseSync(summariesPath);
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT "",
          workspace_uris TEXT NOT NULL DEFAULT "[]",
          parent_conversation_id TEXT NOT NULL DEFAULT ""
        );
        CREATE TABLE conversation_parents (
          conversation_id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL
        );
      `);
      sumDb
        .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)")
        .run("conv-live", "Live chat", JSON.stringify([`file://${projDir}`]), "");
      sumDb
        .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)")
        .run("conv-hist", "Historical child", JSON.stringify([`file://${projDir}`]), "");
      sumDb
        .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)")
        .run("conv-dup", "Duplicated chat", JSON.stringify([`file://${projDir}`]), "");
      sumDb.prepare("INSERT INTO conversation_parents VALUES (?, ?)").run("conv-hist", "conv-live");
      sumDb.close();

      const t0 = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();
      const liveTx = join(logsDir1, "transcript.jsonl");
      const histTx = join(logsDir2, "transcript.jsonl");
      const dupTx = join(logsDir3, "transcript.jsonl");

      writeJsonl(liveTx, [
        { type: "USER_INPUT", step_index: 0, source: "USER_EXPLICIT", content: "Hello", created_at: new Date(t0).toISOString() },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          status: "DONE",
          model: "gemini-4-neon-xhigh",
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_tokens: 500,
          tool_calls: [{ name: "run_command", args: {} }],
          created_at: new Date(t0 + 2_000).toISOString(),
        },
        {
          type: "PLANNER_RESPONSE",
          step_index: 2,
          status: "RUNNING",
          model: "gemini-4-neon-xhigh",
          input_tokens: 10,
          output_tokens: 10,
          cache_read_tokens: 0,
          created_at: new Date(t0 + 3_000).toISOString(),
        },
        {
          type: "PLANNER_RESPONSE",
          step_index: 3,
          status: "CANCELED",
          model: "gemini-4-neon-xhigh",
          input_tokens: 100,
          output_tokens: 50,
          cache_read_tokens: 0,
          created_at: new Date(t0 + 4_000).toISOString(),
        },
      ]);

      writeJsonl(histTx, [
        { type: "USER_INPUT", step_index: 0, source: "USER_EXPLICIT", content: "Backfill", created_at: new Date(t0 + 10_000).toISOString() },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          status: "DONE",
          model: "claude-opus-5-5-medium",
          input_tokens: 400,
          output_tokens: 100,
          cache_read_tokens: 0,
          tool_calls: [{ name: "read_file", args: {} }],
          created_at: new Date(t0 + 12_000).toISOString(),
        },
      ]);

      // conv-dup copies conv-live step 1 (exact created_at, model, tokens) and adds 1 unique step.
      writeJsonl(dupTx, [
        { type: "USER_INPUT", step_index: 0, source: "USER_EXPLICIT", content: "Hello", created_at: new Date(t0).toISOString() },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          status: "DONE",
          model: "gemini-4-neon-xhigh",
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_tokens: 500,
          created_at: new Date(t0 + 2_000).toISOString(),
        },
        {
          type: "PLANNER_RESPONSE",
          step_index: 2,
          status: "DONE",
          model: "gemini-4-neon-xhigh",
          input_tokens: 500,
          output_tokens: 100,
          cache_read_tokens: 0,
          created_at: new Date(t0 + 20_000).toISOString(),
        },
      ]);

      const s1 = await handleAntigravityHook(
        "SessionStart",
        { conversationId: "conv-live", workspacePaths: [`file://${projDir}`] },
        db,
        cfg,
        { nowMs: t0, summariesDbPath: summariesPath },
      );
      assert.deepEqual(s1.stdout, {});

      const p1 = await handleAntigravityHook(
        "PreInvocation",
        { conversationId: "conv-live", invocationNum: 0, cwd: projDir },
        db,
        cfg,
        { nowMs: t0 + 1_000, summariesDbPath: summariesPath },
      );
      assert.deepEqual(p1.stdout, {});

      const preTool = await handleAntigravityHook(
        "PreToolUse",
        { conversationId: "conv-live", cwd: projDir, toolCall: { id: "tc-1", name: "run_command" } },
        db,
        cfg,
        { nowMs: t0 + 2_000, summariesDbPath: summariesPath },
      );
      assert.deepEqual(preTool.stdout, { decision: "allow" });

      const postTool = await handleAntigravityHook(
        "PostToolUse",
        { conversationId: "conv-live", cwd: projDir, toolCall: { id: "tc-1", name: "run_command" }, error: "exit status 1" },
        db,
        cfg,
        { nowMs: t0 + 2_400, summariesDbPath: summariesPath },
      );
      assert.deepEqual(postTool.stdout, {});

      const stop = await handleAntigravityHook(
        "Stop",
        {
          conversationId: "conv-live",
          cwd: projDir,
          transcriptPath: liveTx,
          terminationReason: "NO_TOOL_CALL",
        },
        db,
        cfg,
        { nowMs: t0 + 5_000, summariesDbPath: summariesPath },
      );
      assert.deepEqual(stop.stdout, { decision: "allow" });
      assert.equal(stop.shouldBackgroundSync, true);

      // Force backfill on conv-live + conv-hist + conv-dup: no tool double-count & conv-dup step 1 skipped.
      await importAntigravitySessions(db, cfg, { antigravityDir: agRoot, force: true });

      const tools = getToolsBreakdown(db);
      assert.equal(tools.totals.totalCalls, 2); // 1 live hook run_command + 1 historical read_file
      const runCmd = tools.rows.find((r) => r.toolName === "run_command");
      assert.ok(runCmd);
      assert.equal(runCmd.errors, 1);
      assert.equal(runCmd.avgDurationMs, 400);

      const models = getModelsBreakdown(db);
      const neon = models.find((m) => m.modelId === "gemini-4-neon");
      assert.ok(neon);
      assert.equal(neon.provider, "google");
      assert.equal(neon.thinkingLevels, "xhigh");
      assert.equal(neon.calls, 3); // conv-live step 1 (DONE) + step 3 (CANCELED) + conv-dup step 2 (RUNNING & dup step 1 excluded)

      const opus = models.find((m) => m.modelId === "claude-opus-5-5");
      assert.ok(opus);
      assert.equal(opus.provider, "anthropic");
      assert.equal(opus.thinkingLevels, "medium");

      // All Antigravity calls must be priced from API rates with cost_from_provider = 0.
      const agCostRows = db.db
        .prepare("SELECT id, model_id, cost_total, cost_from_provider FROM llm_calls WHERE session_id IN ('ag:conv-live', 'ag:conv-hist', 'ag:conv-dup')")
        .all() as Array<{ id: string; model_id: string; cost_total: number; cost_from_provider: number }>;
      assert.equal(agCostRows.length, 4);
      for (const r of agCostRows) {
        assert.equal(r.cost_from_provider, 0);
        assert.ok(r.cost_total > 0, `expected positive cost for ${r.model_id}`);
      }
      // gemini-4-neon step 1: 1000*3 + 200*15 + 500*0.15 = 6075 / 1e6 = 0.006075
      const neonRow = agCostRows.find((r) => r.id === "ag:llm:conv-live:1")!;
      assert.ok(Math.abs(neonRow.cost_total - 0.006075) < 1e-9);
      // gemini-4-neon step 3 (CANCELED): 100*3 + 50*15 = 1050 / 1e6 = 0.00105
      const canceledRow = agCostRows.find((r) => r.id === "ag:llm:conv-live:3")!;
      assert.ok(Math.abs(canceledRow.cost_total - 0.00105) < 1e-9);
      // conv-dup step 1 must NOT exist.
      assert.equal(agCostRows.find((r) => r.id === "ag:llm:conv-dup:1"), undefined);
      // claude-opus-5-5: 400*4 + 100*20 = 3600 / 1e6 = 0.0036
      const opusRow = agCostRows.find((r) => r.model_id === "claude-opus-5-5")!;
      assert.ok(Math.abs(opusRow.cost_total - 0.0036) < 1e-9);

      const histSess = db.db
        .prepare("SELECT is_subagent, parent_session_id, session_name FROM sessions WHERE id = 'ag:conv-hist'")
        .get() as { is_subagent: number; parent_session_id: string; session_name: string };
      assert.equal(histSess.is_subagent, 1);
      assert.equal(histSess.parent_session_id, "ag:conv-live");
      assert.equal(histSess.session_name, "Historical child");

      const dirtyDays = (db.db.prepare("SELECT entity_key FROM sync_dirty WHERE kind = 'day'").all() as Array<{ entity_key: string }>).map((r) => r.entity_key);
      assert.deepEqual(dirtyDays, ["2026-12-20"]);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers the Antigravity CLI data root for backfill and hook summaries", async () => {
    const dir = makeTempDir();
    const prevHome = process.env.HOME;
    try {
      const cfg = makeConfig(dir);
      const db = new TelemetryDb(cfg.dbPath);
      const fakeHome = join(dir, "home");
      const cliRoot = join(fakeHome, ".gemini", "antigravity-cli");
      const projDir = join(dir, "cli-proj");
      const logsDir = join(cliRoot, "brain", "conv-cli", ".system_generated", "logs");
      mkdirSync(projDir, { recursive: true });
      mkdirSync(logsDir, { recursive: true });

      const summariesPath = join(cliRoot, "conversation_summaries.db");
      const sumDb = new DatabaseSync(summariesPath);
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT "",
          workspace_uris TEXT NOT NULL DEFAULT "[]",
          parent_conversation_id TEXT NOT NULL DEFAULT "",
          app_data_dir TEXT NOT NULL DEFAULT ""
        );
        CREATE TABLE conversation_parents (
          conversation_id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL
        );
      `);
      sumDb
        .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)")
        .run("conv-cli", "Antigravity CLI chat", JSON.stringify([`file://${projDir}`]), "", "antigravity-cli");

      const t0 = new Date(2026, 11, 21, 9, 0, 0, 0).getTime();
      writeJsonl(join(logsDir, "transcript.jsonl"), [
        { type: "USER_INPUT", step_index: 0, source: "USER_EXPLICIT", content: "Hello CLI", created_at: new Date(t0).toISOString() },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          status: "DONE",
          model: "gemini-helium-xhigh",
          input_tokens: 1000,
          output_tokens: 100,
          cache_read_tokens: 200,
          tool_calls: [{ name: "run_command", args: {} }],
          created_at: new Date(t0 + 1_000).toISOString(),
        },
      ]);

      process.env.HOME = fakeHome;
      const imported = await importAntigravitySessions(db, cfg);
      process.env.HOME = prevHome;
      assert.deepEqual(imported.errors, []);
      assert.equal(imported.sessionsImported, 1);
      assert.equal(imported.promptsInserted, 1);
      assert.equal(imported.llmCallsInserted, 1);
      assert.equal(imported.toolCallsInserted, 1);

      const sess = db.db
        .prepare("SELECT agent, session_name, project_id FROM sessions WHERE id = ?")
        .get("ag:conv-cli") as { agent: string; session_name: string; project_id: string };
      assert.equal(sess.agent, "antigravity");
      assert.equal(sess.session_name, "Antigravity CLI chat");
      assert.ok(sess.project_id);

      const model = db.db
        .prepare("SELECT provider, model_id, thinking_level, input_tokens, output_tokens, cache_read_tokens, cost_total, cost_from_provider FROM llm_calls WHERE id = ?")
        .get("ag:llm:conv-cli:1") as {
        provider: string;
        model_id: string;
        thinking_level: string;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cost_total: number;
        cost_from_provider: number;
      };
      assert.equal(model.provider, "google");
      assert.equal(model.model_id, "gemini-helium");
      assert.equal(model.thinking_level, "xhigh");
      assert.equal(model.input_tokens, 1000);
      assert.equal(model.output_tokens, 100);
      assert.equal(model.cache_read_tokens, 200);
      assert.equal(model.cost_from_provider, 0);
      assert.ok(Math.abs(model.cost_total - 0.002265) < 1e-9);

      // Live hook path: derive the CLI summaries DB from transcriptPath without an explicit override.
      const liveLogs = join(cliRoot, "brain", "conv-live-cli", ".system_generated", "logs");
      mkdirSync(liveLogs, { recursive: true });
      sumDb
        .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)")
        .run("conv-live-cli", "Live CLI chat", JSON.stringify([`file://${projDir}`]), "", "antigravity-cli");
      sumDb.close();
      const liveTx = join(liveLogs, "transcript.jsonl");
      writeJsonl(liveTx, [
        { type: "USER_INPUT", step_index: 0, source: "USER_EXPLICIT", content: "Live prompt", created_at: new Date(t0 + 60_000).toISOString() },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          status: "DONE",
          model: "claude-sonnet-5-5-high",
          input_tokens: 300,
          output_tokens: 50,
          cache_read_tokens: 0,
          created_at: new Date(t0 + 61_000).toISOString(),
        },
      ]);

      const started = await handleAntigravityHook(
        "SessionStart",
        { conversationId: "conv-live-cli", cwd: projDir, transcriptPath: liveTx },
        db,
        cfg,
        { nowMs: t0 + 60_000 },
      );
      assert.deepEqual(started.stdout, {});
      const liveSess = db.db
        .prepare("SELECT session_name FROM sessions WHERE id = ?")
        .get("ag:conv-live-cli") as { session_name: string };
      assert.equal(liveSess.session_name, "Live CLI chat");

      const stopped = await handleAntigravityHook(
        "Stop",
        { conversationId: "conv-live-cli", cwd: projDir, transcriptPath: liveTx, terminationReason: "NO_TOOL_CALL" },
        db,
        cfg,
        { nowMs: t0 + 62_000 },
      );
      assert.deepEqual(stopped.stdout, { decision: "allow" });
      assert.equal(stopped.shouldBackgroundSync, true);
      const liveModel = db.db
        .prepare("SELECT provider, model_id, thinking_level FROM llm_calls WHERE id = ?")
        .get("ag:llm:conv-live-cli:1") as { provider: string; model_id: string; thinking_level: string };
      assert.equal(liveModel.provider, "anthropic");
      assert.equal(liveModel.model_id, "claude-sonnet-5-5");
      assert.equal(liveModel.thinking_level, "high");

      db.close();
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("imports OpenCode SQLite DB read-only, adds reasoning into output_tokens, and advances cursor idempotently", async () => {
    const dir = makeTempDir();
    try {
      const cfg = makeConfig(dir);
      const db = new TelemetryDb(cfg.dbPath);
      const projDir = join(dir, "oc-proj");
      mkdirSync(projDir, { recursive: true });
      const ocDbPath = join(dir, "opencode.db");

      const oc = new DatabaseSync(ocDbPath);
      oc.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          directory TEXT NOT NULL,
          title TEXT,
          agent TEXT,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          time_idle INTEGER
        );
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          type TEXT NOT NULL,
          seq INTEGER NOT NULL,
          time_created INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE session_part (
          message_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          type TEXT NOT NULL,
          call_id TEXT,
          time_created INTEGER NOT NULL,
          data TEXT NOT NULL
        );
      `);

      const t0 = new Date(2026, 11, 20, 15, 0, 0, 0).getTime();
      oc.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        "ses-1",
        null,
        projDir,
        "Refactor parser",
        "build",
        t0,
        t0 + 10_000,
        t0 + 10_000,
      );
      oc.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        "ses-2",
        "ses-1",
        projDir,
        "Subagent task",
        "general",
        t0 + 2_000,
        t0 + 8_000,
        t0 + 8_000,
      );

      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-u1",
        "ses-1",
        "user",
        1,
        t0,
        JSON.stringify({ text: "Refactor it", files: ["a.png"], time: { created: t0 } }),
      );
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-a1",
        "ses-1",
        "assistant",
        2,
        t0 + 1_000,
        JSON.stringify({
          model: { id: "deepseek-v4.1-flash", providerID: "opencode-go", variant: "max" },
          finish: "stop",
          cost: 0.02,
          tokens: { input: 300, output: 100, reasoning: 250, cache: { read: 1000, write: 50 } },
          time: { created: t0 + 1_000, completed: t0 + 5_000 },
        }),
      );
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-c1",
        "ses-1",
        "compaction",
        3,
        t0 + 6_000,
        JSON.stringify({
          model: { id: "deepseek-v4.1-flash", providerID: "opencode-go", variant: "max" },
          cost: 0.01,
          tokens: { input: 100, output: 40, reasoning: 60, cache: { read: 0, write: 0 } },
          time: { created: t0 + 6_000, completed: t0 + 7_000 },
        }),
      );
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-idle",
        "ses-1",
        "idle",
        4,
        t0 + 10_000,
        JSON.stringify({ outcome: "ok", time: { created: t0 + 10_000 } }),
      );

      oc.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "m-a1",
        "ses-1",
        0,
        "tool",
        "call-1",
        t0 + 2_000,
        JSON.stringify({
          name: "bash",
          state: { status: "completed" },
          time: { created: t0 + 2_000, ran: t0 + 2_100, completed: t0 + 2_400 },
        }),
      );
      oc.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "m-a1",
        "ses-1",
        1,
        "tool",
        "call-2",
        t0 + 3_000,
        JSON.stringify({
          name: "read",
          state: { status: "error" },
          time: { created: t0 + 3_000, ran: t0 + 3_050, completed: t0 + 3_250 },
        }),
      );
      oc.close();

      const r1 = await importOpenCodeSessions(db, cfg, { openCodeDbPath: ocDbPath });
      assert.deepEqual(r1.errors, []);
      assert.equal(r1.sessionsImported, 1);
      assert.equal(r1.subagentsImported, 1);
      assert.equal(r1.promptsInserted, 1);
      assert.equal(r1.llmCallsInserted, 2);
      assert.equal(r1.toolCallsInserted, 2);

      // Re-run must be idempotent.
      const r2 = await importOpenCodeSessions(db, cfg, { openCodeDbPath: ocDbPath });
      assert.equal(r2.promptsInserted, 0);
      assert.equal(r2.llmCallsInserted, 0);
      assert.equal(r2.toolCallsInserted, 0);

      const models = getModelsBreakdown(db);
      assert.equal(models.length, 1);
      assert.equal(models[0].provider, "opencode-go");
      assert.equal(models[0].modelId, "deepseek-v4.1-flash");
      // Output includes reasoning: (100+250) + (40+60) = 450; reasoning = 310.
      assert.equal(models[0].outputTokens, 450);
      assert.equal(models[0].reasoningTokens, 310);
      // Total: (300+350+1000+50) + (100+100+0+0) = 1900.
      assert.equal(models[0].totalTokens, 1900);
      assert.ok(Math.abs(models[0].costTotal - 0.03) < 1e-6);

      const tools = getToolsBreakdown(db);
      assert.equal(tools.totals.totalCalls, 2);
      assert.equal(tools.totals.errors, 1);

      const subRow = db.db
        .prepare("SELECT is_subagent, parent_session_id FROM sessions WHERE id = 'oc:ses-2'")
        .get() as { is_subagent: number; parent_session_id: string };
      assert.equal(subRow.is_subagent, 1);
      assert.equal(subRow.parent_session_id, "oc:ses-1");

      const dirtyDays = (db.db.prepare("SELECT entity_key FROM sync_dirty WHERE kind = 'day'").all() as Array<{ entity_key: string }>).map((r) => r.entity_key);
      assert.deepEqual(dirtyDays, ["2026-12-20"]);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("estimates $0 opencode-go costs with DeepSeek 2x peak hours, skips forked ancestor messages, and caps multi-day idle gaps", async () => {
    const dir = makeTempDir();
    try {
      const storePath = join(dir, "models-store.json");
      writeFileSync(
        storePath,
        JSON.stringify({
          "opencode-go": {
            models: [
              { id: "deepseek-v4.1-flash", cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 } },
              { id: "glm-5.3", cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 } },
            ],
          },
        }),
        "utf8",
      );

      const cfg: TelemetryConfig = { ...makeConfig(dir), modelsStorePath: storePath };
      const db = new TelemetryDb(cfg.dbPath);
      const projDir = join(dir, "oc-proj-fix");
      mkdirSync(projDir, { recursive: true });
      const ocDbPath = join(dir, "opencode.db");

      const oc = new DatabaseSync(ocDbPath);
      oc.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          fork_session_id TEXT,
          fork_boundary TEXT,
          directory TEXT NOT NULL,
          title TEXT,
          agent TEXT,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          time_idle INTEGER
        );
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          type TEXT NOT NULL,
          seq INTEGER NOT NULL,
          time_created INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE session_part (
          message_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          type TEXT NOT NULL,
          call_id TEXT,
          time_created INTEGER NOT NULL,
          data TEXT NOT NULL
        );
      `);

      // Exact timestamps from request-logs-2026-12-21.csv:
      // Thu 2026-12-17T09:59:57.573Z (peak 2x) and Thu 2026-12-17T10:00:09.209Z (off-peak 1x)
      const peakTs = Date.UTC(2026, 11, 17, 9, 59, 57);
      const offPeakTs = Date.UTC(2026, 11, 17, 10, 0, 9);
      const dayLaterTs = offPeakTs + 48 * 3_600_000;

      // Session 1: $0 opencode-go peak + off-peak + free model + multi-day sleep/idle gap.
      oc.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "ses-main",
        null,
        null,
        null,
        projDir,
        "Main session",
        "build",
        peakTs - 1_000,
        dayLaterTs,
        dayLaterTs,
      );
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-u1",
        "ses-main",
        "user",
        1,
        peakTs - 1_000,
        JSON.stringify({ text: "Run task", time: { created: peakTs - 1_000 } }),
      );
      // Peak 2x call: matches CSV row 729 (in=1467, out=267, reasoning=1623 -> out+reas=1890, cacheRead=483072 -> cost=$0.005606532)
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-peak",
        "ses-main",
        "assistant",
        2,
        peakTs,
        JSON.stringify({
          model: { id: "deepseek-v4.1-flash", providerID: "opencode-go", variant: "max" },
          finish: "tool-calls",
          cost: 0,
          tokens: { input: 1467, output: 267, reasoning: 1623, cache: { read: 483072, write: 0 } },
          time: { created: peakTs, streamed: peakTs + 5_000, completed: peakTs + 6_000 },
        }),
      );
      // Off-peak 1x call: matches CSV row 2 (in=337, out=95, reasoning=314 -> out+reas=409, cacheRead=205824 -> cost=$0.000913422)
      // Also has a 48h sleep stall between streamed (5s) and completed (48h) that must NOT count as active hours.
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-offpeak",
        "ses-main",
        "assistant",
        3,
        offPeakTs,
        JSON.stringify({
          model: { id: "deepseek-v4.1-flash", providerID: "opencode-go", variant: "max" },
          finish: "stop",
          cost: 0,
          tokens: { input: 337, output: 95, reasoning: 314, cache: { read: 205824, write: 0 } },
          time: { created: offPeakTs, streamed: offPeakTs + 5_000, completed: offPeakTs + 24 * 3_600_000 },
        }),
      );
      // Free model must remain $0 even with tokens.
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-free",
        "ses-main",
        "assistant",
        4,
        offPeakTs + 6_000,
        JSON.stringify({
          model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "max" },
          finish: "stop",
          cost: 0,
          tokens: { input: 5000, output: 1000, reasoning: 500, cache: { read: 10000, write: 0 } },
          time: { created: offPeakTs + 6_000, streamed: offPeakTs + 8_000, completed: offPeakTs + 8_000 },
        }),
      );
      // Idle arrives 48 hours later on restart — must NOT extend run by 48h.
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-idle-late",
        "ses-main",
        "idle",
        5,
        dayLaterTs,
        JSON.stringify({ outcome: "failed", time: { created: dayLaterTs } }),
      );
      oc.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "m-peak",
        "ses-main",
        0,
        "tool",
        "tc-orig",
        peakTs + 5_000,
        JSON.stringify({
          name: "bash",
          state: { status: "completed" },
          time: { created: peakTs + 5_000, ran: peakTs + 5_100, completed: peakTs + 5_500 },
        }),
      );

      // Session 2: Forked from ses-main through m-offpeak — copied ancestor messages must be skipped.
      const forkCreated = offPeakTs + 60_000;
      oc.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "ses-fork",
        null,
        "ses-main",
        JSON.stringify({ type: "through", messageID: "m-offpeak" }),
        projDir,
        "Main session (fork #1)",
        "build",
        forkCreated,
        forkCreated + 10_000,
        forkCreated + 10_000,
      );
      // Copied ancestor rows (seq <= 3) with synthetic fork IDs
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-fork-copy_1",
        "ses-fork",
        "user",
        1,
        peakTs - 1_000,
        JSON.stringify({ text: "Run task", time: { created: peakTs - 1_000 } }),
      );
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-fork-copy_2",
        "ses-fork",
        "assistant",
        2,
        peakTs,
        JSON.stringify({
          model: { id: "deepseek-v4.1-flash", providerID: "opencode-go", variant: "max" },
          finish: "tool-calls",
          cost: 0,
          tokens: { input: 1467, output: 267, reasoning: 1623, cache: { read: 483072, write: 0 } },
          time: { created: peakTs, streamed: peakTs + 5_000, completed: peakTs + 6_000 },
        }),
      );
      oc.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "m-fork-copy_2",
        "ses-fork",
        0,
        "tool",
        "tc-orig",
        peakTs + 5_000,
        JSON.stringify({
          name: "bash",
          state: { status: "completed" },
          time: { created: peakTs + 5_000, ran: peakTs + 5_100, completed: peakTs + 5_500 },
        }),
      );
      // Post-fork message (seq > 3) MUST be imported.
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-fork-u2",
        "ses-fork",
        "user",
        10,
        forkCreated + 1_000,
        JSON.stringify({ text: "Continue on fork", time: { created: forkCreated + 1_000 } }),
      );
      oc.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
        "m-fork-a2",
        "ses-fork",
        "assistant",
        11,
        forkCreated + 2_000,
        JSON.stringify({
          model: { id: "glm-5.3", providerID: "opencode-go", variant: "max" },
          finish: "stop",
          cost: 0,
          tokens: { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: forkCreated + 2_000, streamed: forkCreated + 4_000, completed: forkCreated + 4_000 },
        }),
      );
      oc.close();

      const res = await importOpenCodeSessions(db, cfg, { openCodeDbPath: ocDbPath });
      assert.deepEqual(res.errors, []);
      // Only 2 prompts (1 main + 1 post-fork), 4 llm_calls (3 main + 1 post-fork), 1 tool (copied fork tool skipped).
      assert.equal(res.promptsInserted, 2);
      assert.equal(res.llmCallsInserted, 4);
      assert.equal(res.toolCallsInserted, 1);

      const peakRow = db.db
        .prepare("SELECT cost_total, cost_from_provider, duration_ms FROM llm_calls WHERE id = 'oc:llm:ses-main:m-peak'")
        .get() as { cost_total: number; cost_from_provider: number; duration_ms: number };
      assert.equal(peakRow.cost_from_provider, 0);
      assert.ok(Math.abs(peakRow.cost_total - 0.005606532) < 1e-8, `expected peak 2x cost 0.005606532, got ${peakRow.cost_total}`);
      assert.equal(peakRow.duration_ms, 5_000);

      const offPeakRow = db.db
        .prepare("SELECT cost_total, cost_from_provider, duration_ms FROM llm_calls WHERE id = 'oc:llm:ses-main:m-offpeak'")
        .get() as { cost_total: number; cost_from_provider: number; duration_ms: number };
      assert.equal(offPeakRow.cost_from_provider, 0);
      assert.ok(Math.abs(offPeakRow.cost_total - 0.000913422) < 1e-8, `expected off-peak 1x cost 0.000913422, got ${offPeakRow.cost_total}`);
      assert.equal(offPeakRow.duration_ms, 5_000);

      const freeRow = db.db
        .prepare("SELECT cost_total FROM llm_calls WHERE id = 'oc:llm:ses-main:m-free'")
        .get() as { cost_total: number };
      assert.equal(freeRow.cost_total, 0);

      // GLM-5.3 has NO peak multiplier (flat $1.40/1M input).
      const glmRow = db.db
        .prepare("SELECT cost_total FROM llm_calls WHERE id = 'oc:llm:ses-fork:m-fork-a2'")
        .get() as { cost_total: number };
      assert.ok(Math.abs(glmRow.cost_total - 1.4) < 1e-9);

      // Main run must NOT include the 24h stall or 48h delayed idle (actual span is ~21 seconds).
      const mainRun = db.db
        .prepare("SELECT active_ms FROM agent_runs WHERE session_id = 'oc:ses-main'")
        .get() as { active_ms: number };
      assert.ok(mainRun.active_ms > 0 && mainRun.active_ms < 60_000, `expected <60s active_ms, got ${mainRun.active_ms}`);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads PricingCatalog with priority, dot/hyphen matching, tiers, overrides, and reprices $0 antigravity/claude/opencode rows", () => {
    const dir = makeTempDir();
    try {
      const storePath = join(dir, "models-store.json");
      writeFileSync(
        storePath,
        JSON.stringify({
          "opencode-go": {
            models: [
              { id: "gemini-4-neon", cost: { input: 99, output: 99, cacheRead: 99, cacheWrite: 0 } },
              { id: "deepseek-v4.1-flash", cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 } },
              { id: "glm-5.3", cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 } },
            ],
          },
          openrouter: {
            models: [
              { id: "google/gemini-4-neon", cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 0 } },
              { id: "google/gemini-4-neon:batch", cost: { input: 0.1, output: 0.1, cacheRead: 0.1, cacheWrite: 0 } },
              { id: "~anthropic/claude-opus-latest", cost: { input: 99, output: 99, cacheRead: 99, cacheWrite: 99 } },
              { id: "anthropic/claude-opus-5.5", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
              { id: "google/free-model", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
            ],
          },
          google: {
            models: [
              {
                id: "gemini-4-neon",
                cost: {
                  input: 3,
                  output: 15,
                  cacheRead: 0.15,
                  cacheWrite: 0,
                  tiers: [{ inputTokensAbove: 200_000, input: 6, output: 30, cacheRead: 0.3, cacheWrite: 0 }],
                },
              },
            ],
          },
        }),
        "utf8",
      );

      const catalog = new PricingCatalog({
        modelsStorePath: storePath,
        overrides: {
          "custom-model": { input: 10, output: 20, cacheRead: 1, cacheWrite: 2 },
        },
        includeBuiltins: false,
      });

      // google wins over openrouter & opencode-go stays provider-scoped (never leaks to bare/other providers).
      const base = catalog.estimate("google", "gemini-4-neon", {
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 50_000,
        cacheWriteTokens: 0,
      })!;
      assert.ok(Math.abs(base.costTotal - (0.3 + 0.15 + 0.0075)) < 1e-9);
      assert.equal(
        catalog.estimate("other", "deepseek-v4.1-flash", {
          inputTokens: 100_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        }),
        null,
      );

      // opencode-go DeepSeek peak vs off-peak vs weekend vs non-DeepSeek.
      const peakMonMorning = Date.UTC(2026, 11, 21, 2, 30, 0); // Mon 02:30 UTC (peak 01-04)
      const peakThu = Date.UTC(2026, 11, 17, 9, 59, 57); // Thu 09:59 UTC (peak 06-10)
      const offPeakThu = Date.UTC(2026, 11, 17, 10, 0, 9); // Thu 10:00 UTC (off-peak)
      const weekendSun = Date.UTC(2026, 11, 20, 8, 0, 0); // Sun 08:00 UTC (weekend -> off-peak)

      const dsPeak1 = catalog.estimate(
        "opencode-go",
        "deepseek-v4.1-flash",
        { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        { createdAtMs: peakMonMorning },
      )!;
      assert.ok(Math.abs(dsPeak1.costTotal - 0.3) < 1e-9);

      const dsPeak2 = catalog.estimate(
        "opencode-go",
        "deepseek-v4.1-flash",
        { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        { createdAtMs: peakThu },
      )!;
      assert.ok(Math.abs(dsPeak2.costTotal - 0.3) < 1e-9);

      const dsOffPeak = catalog.estimate(
        "opencode-go",
        "deepseek-v4.1-flash",
        { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        { createdAtMs: offPeakThu },
      )!;
      assert.ok(Math.abs(dsOffPeak.costTotal - 0.15) < 1e-9);

      const dsWeekend = catalog.estimate(
        "opencode-go",
        "deepseek-v4.1-flash",
        { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        { createdAtMs: weekendSun },
      )!;
      assert.ok(Math.abs(dsWeekend.costTotal - 0.15) < 1e-9);

      const glmDuringPeak = catalog.estimate(
        "opencode-go",
        "glm-5.3",
        { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        { createdAtMs: peakThu },
      )!;
      assert.ok(Math.abs(glmDuringPeak.costTotal - 1.4) < 1e-9);

      // Above 200k promptTokens (input + cacheRead), tier applies.
      const tiered = catalog.estimate("google", "gemini-4-neon", {
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 150_000,
        cacheWriteTokens: 0,
      })!;
      assert.ok(Math.abs(tiered.costTotal - (0.6 + 0.3 + 0.045)) < 1e-9);

      // Hyphenated ID matches openrouter's dotted ID.
      const opus = catalog.estimate("anthropic", "claude-opus-5-5", {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })!;
      assert.ok(Math.abs(opus.costTotal - 4) < 1e-9);

      // Zero-rate, -free suffix, & ~ aliases are skipped.
      assert.equal(catalog.estimate("google", "free-model", { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null);
      assert.equal(catalog.estimate("opencode", "deepseek-v4.1-flash-free", { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null);
      assert.equal(catalog.estimate("anthropic", "~anthropic/claude-opus-latest", { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null);

      // Overrides win.
      const ov = catalog.estimate("other", "custom-model", { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })!;
      assert.ok(Math.abs(ov.costTotal - 10) < 1e-9);

      // Test repriceZeroCostLlmCalls leaves claude-code subagents & free models at $0 while pricing AG, main CC, and opencode $0 rows.
      const cfg = makeConfig(dir);
      const db = new TelemetryDb(cfg.dbPath);
      const now = peakThu;
      db.upsertProject({ id: "p1", machine_id: "m1", name: "p", root_path: dir, repo_remote: null, created_at_ms: now, updated_at_ms: now });
      db.upsertSession({ id: "ag:s1", machine_id: "m1", project_id: "p1", agent: "antigravity", mode: "antigravity", git_branch: null, session_name: null, is_subagent: 0, parent_session_id: null, is_ephemeral: 0, started_at_ms: now, ended_at_ms: now, updated_at_ms: now });
      db.upsertSession({ id: "cc:main", machine_id: "m1", project_id: "p1", agent: "claude-code", mode: "cli", git_branch: null, session_name: null, is_subagent: 0, parent_session_id: null, is_ephemeral: 0, started_at_ms: now, ended_at_ms: now, updated_at_ms: now });
      db.upsertSession({ id: "cc:main:sub:a1", machine_id: "m1", project_id: "p1", agent: "claude-code", mode: "subagent", git_branch: null, session_name: null, is_subagent: 1, parent_session_id: "cc:main", is_ephemeral: 0, started_at_ms: now, ended_at_ms: now, updated_at_ms: now });
      db.upsertSession({ id: "oc:s1", machine_id: "m1", project_id: "p1", agent: "opencode", mode: "build", git_branch: null, session_name: null, is_subagent: 0, parent_session_id: null, is_ephemeral: 0, started_at_ms: now, ended_at_ms: now, updated_at_ms: now });

      const insertCall = (id: string, sessionId: string, provider: string, modelId: string, createdAtMs = now) => {
        db.insertLlmCall({
          id,
          machine_id: "m1",
          session_id: sessionId,
          local_date: "2026-12-17",
          source: "assistant",
          provider,
          model_id: modelId,
          selected_model: modelId,
          thinking_level: null,
          stop_reason: null,
          input_tokens: 100_000,
          output_tokens: 10_000,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 110_000,
          cost_input: 0,
          cost_output: 0,
          cost_cache_read: 0,
          cost_cache_write: 0,
          cost_total: 0,
          cost_from_provider: 0,
          duration_ms: null,
          deduped: 0,
          created_at_ms: createdAtMs,
        });
      };

      insertCall("c-ag", "ag:s1", "google", "gemini-4-neon");
      insertCall("c-cc-main", "cc:main", "anthropic", "claude-opus-5-5");
      insertCall("c-cc-sub", "cc:main:sub:a1", "anthropic", "claude-opus-5-5");
      insertCall("c-oc-go", "oc:s1", "opencode-go", "deepseek-v4.1-flash", peakThu);
      insertCall("c-oc-free", "oc:s1", "opencode", "deepseek-v4.1-flash-free", peakThu);

      // Clear dirty tracking before reprice to prove only repriced day/sessions are marked dirty.
      db.db.exec("DELETE FROM sync_dirty");

      const dry = db.repriceZeroCostLlmCalls((p, m, t, o) => catalog.estimate(p, m, t, o), { dryRun: true });
      assert.equal(dry.updated, 4);
      const afterDry = db.db.prepare("SELECT cost_total FROM llm_calls WHERE id = 'c-ag'").get() as { cost_total: number };
      assert.equal(afterDry.cost_total, 0);
      assert.deepEqual(db.countPendingSyncRows(), { projects: 0, sessions: 0, days: 0 });

      const applied = db.repriceZeroCostLlmCalls((p, m, t, o) => catalog.estimate(p, m, t, o));
      assert.equal(applied.updated, 4);
      assert.equal(applied.updatedRows.length, 4);
      assert.deepEqual(db.countPendingSyncRows(), { projects: 0, sessions: 4, days: 1 });
      const dirtySessions = (db.db.prepare("SELECT entity_key FROM sync_dirty WHERE kind = 'session' ORDER BY entity_key").all() as Array<{ entity_key: string }>).map((r) => r.entity_key);
      assert.deepEqual(dirtySessions, ["ag:s1", "cc:main", "cc:main:sub:a1", "oc:s1"]);

      const costOf = (id: string) => (db.db.prepare("SELECT cost_total FROM llm_calls WHERE id = ?").get(id) as { cost_total: number }).cost_total;
      assert.ok(costOf("c-ag") > 0);
      assert.ok(costOf("c-cc-main") > 0);
      assert.ok(costOf("c-cc-sub") > 0);
      // Peak Thu 2x: 100k * 0.30/1M + 10k * 1.20/1M = 0.03 + 0.012 = 0.042
      assert.ok(Math.abs(costOf("c-oc-go") - 0.042) < 1e-9, `expected 0.042, got ${costOf("c-oc-go")}`);
      assert.equal(costOf("c-oc-free"), 0);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("subscribes to OpenCode v2 events, coalesces bursts, schedules trailing sync, and cleans up on dispose", async () => {
    type SpawnOptions = { detached: boolean; stdio: string };
    type SubscribeOpts = { types: string[]; signal: AbortSignal };
    type PluginModule = {
      TRIGGER_EVENT_TYPES: string[];
      createOpenCodeTelemetryPlugin: (opts?: {
        cliBin?: string;
        coalesceMs?: number;
        minIntervalMs?: number;
        spawnImpl?: (cmd: string, args: string[], options: SpawnOptions) => { unref: () => void };
      }) => {
        id: string;
        setup: (ctx: {
          event: { subscribe: (opts: SubscribeOpts) => AsyncIterable<unknown> };
        }) => () => void;
      };
      default: { id: string; setup: (...args: unknown[]) => unknown };
    };

    const pluginUrl = new URL("../../adapters/opencode/telemetry.js", import.meta.url).href;
    const mod = (await import(pluginUrl)) as PluginModule;
    assert.equal(mod.default.id, "agent-telemetry");
    assert.equal(typeof mod.default.setup, "function");

    const spawns: Array<{ cmd: string; args: string[]; options: SpawnOptions }> = [];
    let unrefCount = 0;
    let sub!: SubscribeOpts;
    const queue: unknown[] = [];
    let waiter: (() => void) | null = null;
    let closed = false;

    const wake = () => {
      const w = waiter;
      waiter = null;
      w?.();
    };
    const pushEvent = (ev: unknown) => {
      queue.push(ev);
      wake();
    };
    const closeStream = () => {
      closed = true;
      wake();
    };

    const stream: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                waiter = resolve;
              });
            }
            if (queue.length > 0) {
              return { value: queue.shift(), done: false };
            }
            return { value: undefined, done: true };
          },
        };
      },
    };

    const plugin = mod.createOpenCodeTelemetryPlugin({
      cliBin: "/tmp/fake-cli",
      coalesceMs: 15,
      minIntervalMs: 80,
      spawnImpl(cmd, args, options) {
        spawns.push({ cmd, args, options });
        return {
          unref() {
            unrefCount += 1;
          },
        };
      },
    });

    const dispose = plugin.setup({
      event: {
        subscribe(opts) {
          sub = opts;
          opts.signal.addEventListener("abort", closeStream, { once: true });
          return stream;
        },
      },
    });

    assert.equal(typeof dispose, "function");
    assert.ok(sub);
    assert.deepEqual(sub.types, mod.TRIGGER_EVENT_TYPES);
    assert.equal(sub.signal.aborted, false);

    // Rapid paired events coalesce into one spawn.
    pushEvent({ type: "session.step.ended" });
    pushEvent({ type: "session.execution.succeeded" });
    await delay(40);
    assert.equal(spawns.length, 1);
    assert.equal(unrefCount, 1);
    assert.deepEqual(spawns[0], {
      cmd: "/tmp/fake-cli",
      args: ["import", "opencode", "--sync", "--background"],
      options: { detached: true, stdio: "ignore" },
    });

    // Event arriving within minIntervalMs is NOT dropped — triggers a trailing spawn.
    pushEvent({ type: "session.execution.succeeded" });
    await delay(30);
    assert.equal(spawns.length, 1);
    await delay(70);
    assert.equal(spawns.length, 2);

    pushEvent({ type: "session.step.ended" });
    await delay(5);
    dispose();
    assert.equal(sub.signal.aborted, true);
    await delay(110);
    assert.equal(spawns.length, 2);
  });
  it("imports Hermes state.db sessions, prompts, tools, usage, and incremental updates", async () => {
    const dir = makeTempDir();
    try {
      const cfg = makeConfig(dir);
      const db = new TelemetryDb(cfg.dbPath);
      const hermesDbPath = join(dir, "state.db");
      const projDir = join(dir, "hermes-project");
      mkdirSync(projDir, { recursive: true });

      const hermes = new DatabaseSync(hermesDbPath);
      hermes.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT,
          model TEXT,
          started_at REAL,
          ended_at REAL,
          parent_session_id TEXT,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          reasoning_tokens INTEGER,
          cwd TEXT,
          git_branch TEXT,
          billing_provider TEXT,
          estimated_cost_usd REAL,
          actual_cost_usd REAL,
          cost_status TEXT,
          title TEXT,
          message_count INTEGER,
          api_call_count INTEGER,
          last_activity_at REAL
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT,
          tool_call_id TEXT,
          tool_calls TEXT,
          tool_name TEXT,
          timestamp REAL NOT NULL,
          finish_reason TEXT,
          _compressed_summary INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE session_model_usage (
          session_id TEXT NOT NULL,
          model TEXT NOT NULL,
          billing_provider TEXT NOT NULL DEFAULT '',
          task TEXT NOT NULL DEFAULT '',
          api_call_count INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens INTEGER NOT NULL DEFAULT 0,
          estimated_cost_usd REAL NOT NULL DEFAULT 0,
          actual_cost_usd REAL NOT NULL DEFAULT 0,
          first_seen REAL,
          last_seen REAL
        );
      `);
      const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();
      const sec = (ms: number) => ms / 1000;
      hermes
        .prepare(
          `INSERT INTO sessions (
             id, source, model, started_at, ended_at, parent_session_id,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
             cwd, git_branch, billing_provider, estimated_cost_usd, actual_cost_usd, cost_status,
             title, message_count, api_call_count, last_activity_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "hermes-sess-1", "local", "deepseek-v4.1-flash", sec(t0), sec(t0 + 5_000), null,
          250, 110, 1000, 0, 20, projDir, "main", "opencode-go", 0.01, null, "estimated",
          "Hermes test session", 4, 2, sec(t0 + 5_000),
        );
      hermes
        .prepare(
          `INSERT INTO session_model_usage (
             session_id, model, billing_provider, task, api_call_count,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
             estimated_cost_usd, actual_cost_usd, first_seen, last_seen
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("hermes-sess-1", "deepseek-v4.1-flash", "opencode-go", "", 2, 200, 100, 1000, 0, 20, 0.01, 0, sec(t0 + 1_000), sec(t0 + 4_000));
      hermes
        .prepare(
          `INSERT INTO session_model_usage (
             session_id, model, billing_provider, task, api_call_count,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
             estimated_cost_usd, actual_cost_usd, first_seen, last_seen
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("hermes-sess-1", "deepseek-v4.1-flash", "opencode-go", "title_generation", 1, 50, 10, 0, 0, 0, 0, 0, sec(t0 + 500), sec(t0 + 500));

      const insertMessage = hermes.prepare(
        `INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp, finish_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertMessage.run("hermes-sess-1", "user", "hello hermes", null, null, null, sec(t0), null);
      insertMessage.run(
        "hermes-sess-1",
        "assistant",
        "",
        null,
        JSON.stringify([{ id: "call-1", function: { name: "terminal" } }]),
        null,
        sec(t0 + 2_000),
        "tool_calls",
      );
      insertMessage.run("hermes-sess-1", "tool", '{"output":"ok"}', "call-1", null, "terminal", sec(t0 + 3_000), null);
      insertMessage.run("hermes-sess-1", "assistant", "done", null, null, null, sec(t0 + 5_000), "stop");

      const first = await importHermesSessions(db, cfg, { hermesDbPath });
      assert.deepEqual(first.errors, []);
      assert.equal(first.sessionsScanned, 1);
      assert.equal(first.sessionsImported, 1);
      assert.equal(first.promptsInserted, 1);
      assert.equal(first.llmCallsInserted, 3);
      assert.equal(first.toolCallsInserted, 1);
      assert.equal(first.agentRunsUpserted, 1);

      const usage = db.db
        .prepare("SELECT COUNT(*) c, SUM(input_tokens) inp, SUM(output_tokens) outp, SUM(cache_read_tokens) cr FROM llm_calls WHERE session_id = ?")
        .get("hermes:hermes-sess-1") as { c: number; inp: number; outp: number; cr: number };
      assert.equal(usage.c, 3);
      assert.equal(usage.inp, 250);
      assert.equal(usage.outp, 110);
      assert.equal(usage.cr, 1000);
      const tool = db.db
        .prepare("SELECT tool_name, duration_ms, is_error, blocked FROM tool_calls WHERE session_id = ?")
        .get("hermes:hermes-sess-1") as { tool_name: string; duration_ms: number; is_error: number; blocked: number };
      assert.equal(tool.tool_name, "terminal");
      assert.equal(tool.duration_ms, 1000);
      assert.equal(tool.is_error, 0);
      assert.equal(tool.blocked, 0);
      const sess = db.db
        .prepare("SELECT agent, mode, project_id, session_name FROM sessions WHERE id = ?")
        .get("hermes:hermes-sess-1") as { agent: string; mode: string; project_id: string; session_name: string };
      assert.equal(sess.agent, "hermes");
      assert.equal(sess.mode, "local");
      assert.equal(sess.session_name, "Hermes test session");

      const second = await importHermesSessions(db, cfg, { hermesDbPath });
      assert.equal(second.skippedUnchanged, 1);
      assert.equal(second.sessionsImported, 0);

      // Grow the session: replacement import must update rows without duplicating them.
      hermes
        .prepare("UPDATE session_model_usage SET api_call_count = 3, input_tokens = 300, output_tokens = 150, last_seen = ? WHERE session_id = ? AND task = ''")
        .run(sec(t0 + 6_000), "hermes-sess-1");
      hermes
        .prepare("UPDATE sessions SET input_tokens = 350, output_tokens = 160, api_call_count = 3, message_count = 6, last_activity_at = ?, ended_at = ? WHERE id = ?")
        .run(sec(t0 + 6_000), sec(t0 + 6_000), "hermes-sess-1");
      insertMessage.run("hermes-sess-1", "user", "second prompt", null, null, null, sec(t0 + 5_500), null);
      insertMessage.run("hermes-sess-1", "assistant", "second done", null, null, null, sec(t0 + 6_000), "stop");

      const third = await importHermesSessions(db, cfg, { hermesDbPath });
      assert.deepEqual(third.errors, []);
      assert.equal(third.sessionsImported, 1);
      const after = db.db
        .prepare("SELECT COUNT(*) c, SUM(input_tokens) inp FROM llm_calls WHERE session_id = ?")
        .get("hermes:hermes-sess-1") as { c: number; inp: number };
      assert.equal(after.c, 4);
      assert.equal(after.inp, 350);
      const promptsAfter = db.db
        .prepare("SELECT COUNT(*) c FROM prompts WHERE session_id = ?")
        .get("hermes:hermes-sess-1") as { c: number };
      assert.equal(promptsAfter.c, 2);

      hermes.close();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
