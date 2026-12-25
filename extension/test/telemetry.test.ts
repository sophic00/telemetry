import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { TelemetryCollector } from "../src/collector.ts";
import { registerTelemetryCommand } from "../src/command.ts";
import { loadConfig, type TelemetryConfig } from "../src/config.ts";
import { TelemetryDb } from "../src/db.ts";
import { registerTelemetry } from "../src/index.ts";
import type { ExtensionAPI, ExtensionContext, SessionEntry, Usage } from "../src/pi-types.ts";
import { resolveProject } from "../src/project.ts";
import { getModelsBreakdown, getPeriodSummary, getToolsBreakdown } from "../src/queries.ts";
import { SHARED_SCHEMA_SQL } from "../src/schema.ts";
import { splitRunAcrossMidnights, toLocalDate } from "../src/time.ts";

function makeTempDir(prefix = "pi-telemetry-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeConfig(dir: string, overrides: Partial<TelemetryConfig> = {}): TelemetryConfig {
  return {
    enabled: true,
    dbPath: join(dir, "telemetry.sqlite"),
    configPath: join(dir, "telemetry.json"),
    machineId: "test-machine-1",
    heartbeatIntervalMs: 20_000,
    syncEnabled: false,
    syncUrl: "",
    syncToken: "",
    syncBatchSize: 200,
    syncTimeoutMs: 4_000,
    ...overrides,
  };
}

function makeUsage(partial: Partial<Usage> = {}): Usage {
  return {
    input: 100,
    output: 50,
    cacheRead: 200,
    cacheWrite: 10,
    reasoning: 20,
    totalTokens: 360,
    cost: {
      input: 0.001,
      output: 0.002,
      cacheRead: 0.0002,
      cacheWrite: 0.0001,
      total: 0.0033,
      totalFromProvider: false,
    },
    ...partial,
  };
}

class MockPiHarness {
  readonly handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  readonly commands = new Map<string, any>();
  readonly registeredTools: unknown[] = [];
  readonly sentMessages: unknown[] = [];
  readonly appendedEntries: unknown[] = [];
  readonly notifications: Array<{ message: string; type?: string }> = [];

  readonly api: ExtensionAPI;

  constructor() {
    const self = this;
    this.api = {
      on(event: any, handler: any) {
        const list = self.handlers.get(event) ?? [];
        list.push(handler);
        self.handlers.set(event, list);
        return () => {};
      },
      registerCommand(name: string, options: unknown) {
        self.commands.set(name, options);
      },
      // Extra properties to verify nothing forbidden is ever called:
      registerTool(t: unknown) {
        self.registeredTools.push(t);
      },
      sendMessage(m: unknown) {
        self.sentMessages.push(m);
      },
      appendEntry(t: unknown, d: unknown) {
        self.appendedEntries.push({ t, d });
      },
    } as unknown as ExtensionAPI;
  }

  async emit(eventName: string, event: any, ctx: ExtensionContext): Promise<any[]> {
    const list = this.handlers.get(eventName) ?? [];
    const results: any[] = [];
    for (const fn of list) {
      results.push(await fn(event, ctx));
    }
    return results;
  }

  makeContext(overrides: {
    cwd?: string;
    sessionId?: string;
    sessionFile?: string | undefined;
    parentSession?: string;
    entries?: SessionEntry[];
    model?: { id: string; provider?: string };
    thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
    mode?: "tui" | "rpc" | "json" | "print";
  } = {}): ExtensionContext {
    const entries = overrides.entries ?? [];
    const cwd = overrides.cwd ?? "/tmp/project-a";
    const sessionId = overrides.sessionId ?? "sess-1";
    const notifications = this.notifications;
    return {
      mode: overrides.mode ?? "tui",
      hasUI: true,
      cwd,
      model: overrides.model ?? { id: "quber-standard", provider: "quber" },
      thinkingLevel: overrides.thinkingLevel ?? "high",
      ui: {
        notify(message, type) {
          notifications.push({ message, type });
        },
      },
      sessionManager: {
        getCwd: () => cwd,
        getSessionId: () => sessionId,
        getSessionFile: () => ("sessionFile" in overrides ? overrides.sessionFile : `/tmp/${sessionId}.jsonl`),
        getHeader: () => ({
          type: "session",
          id: sessionId,
          timestamp: new Date().toISOString(),
          cwd,
          parentSession: overrides.parentSession,
        }),
        getEntries: () => entries,
        getSessionName: () => undefined,
      },
    };
  }
}

describe("Pi Telemetry Extension", () => {
  it("keeps local schema matching 0001+0002 and D1 rollup migration 0003 PRAGMA-free", () => {
    const mig1 = readFileSync(new URL("../../app/migrations/0001_initial.sql", import.meta.url), "utf8");
    const mig2 = readFileSync(new URL("../../app/migrations/0002_add_agent.sql", import.meta.url), "utf8");
    const mig3 = readFileSync(new URL("../../app/migrations/0003_rollups.sql", import.meta.url), "utf8");
    assert.doesNotMatch(SHARED_SCHEMA_SQL.replace(/--.*$/gm, ""), /\bPRAGMA\b/i);
    assert.doesNotMatch(mig3.replace(/--.*$/gm, ""), /\bPRAGMA\b/i);

    const inspectSchema = (sqls: string[]) => {
      const db = new DatabaseSync(":memory:");
      try {
        for (const s of sqls) db.exec(s);
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as Array<{ name: string }>;
        const cols: Record<string, Array<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>> = {};
        for (const t of tables) {
          cols[t.name] = (db.prepare(`PRAGMA table_info(${t.name})`).all() as Array<{
            name: string;
            type: string;
            notnull: number;
            dflt_value: string | null;
            pk: number;
          }>).map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }));
        }
        const indexes = (
          db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{
            name: string;
            tbl_name: string;
          }>
        );
        return { cols, indexes };
      } finally {
        db.close();
      }
    };

    assert.deepEqual(inspectSchema([SHARED_SCHEMA_SQL]), inspectSchema([mig1, mig2]));
    const d1Schema = inspectSchema([mig1, mig2, mig3]);
    assert.deepEqual(Object.keys(d1Schema.cols).sort(), [
      "daily_model_stats",
      "daily_stats",
      "daily_tool_stats",
      "projects",
      "session_days",
      "sessions",
      "sync_meta",
    ]);
  });

  it("migrates v1 SQLite database through v2 and v3, populates sync_dirty, and drains projects -> sessions -> days", () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, "legacy-v1.sqlite");
      const mig1 = readFileSync(new URL("../../app/migrations/0001_initial.sql", import.meta.url), "utf8");
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL);
        CREATE TABLE sync_state (
          table_name TEXT PRIMARY KEY,
          cursor_ms INTEGER NOT NULL DEFAULT 0,
          cursor_id TEXT NOT NULL DEFAULT '',
          last_synced_at_ms INTEGER,
          last_error TEXT
        );
      `);
      legacy.exec(mig1);
      legacy.prepare("INSERT INTO schema_migrations (version, applied_at_ms) VALUES (1, ?)").run(1000);
      legacy.prepare("INSERT INTO projects (id, machine_id, name, root_path, created_at_ms, updated_at_ms) VALUES ('p0', 'm1', 'proj', '/tmp/p', 1000, 1000)").run();
      legacy.prepare("INSERT INTO sessions (id, machine_id, project_id, mode, started_at_ms, updated_at_ms) VALUES ('s0', 'm1', 'p0', 'tui', 1000, 1000)").run();
      legacy.prepare("INSERT INTO prompts (id, machine_id, session_id, local_date, source, delivery_mode, char_count, image_count, created_at_ms) VALUES ('pr0', 'm1', 's0', '2026-12-20', 'interactive', 'normal', 5, 0, 1000)").run();
      legacy.close();

      const db = new TelemetryDb(dbPath);
      const sessRow = db.db.prepare("SELECT agent FROM sessions WHERE id = 's0'").get() as { agent: string };
      assert.equal(sessRow.agent, "pi");
      const versions = (db.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>).map((r) => r.version);
      assert.deepEqual(versions, [1, 2, 3]);
      assert.deepEqual(db.countPendingSyncRows(), { projects: 1, sessions: 1, days: 1 });
      db.setHookState("test:k", { ok: true }, 2000);
      assert.deepEqual(db.getHookState("test:k"), { ok: true });
      db.setImporterCursor("imp:k", { pos: 42 }, 2000);
      assert.deepEqual(db.getImporterCursor("imp:k"), { pos: 42 });

      // Add 3 projects + 3 sessions + 3 prompts; with limit=2, projects must drain first, then sessions, then days.
      for (let i = 1; i <= 3; i++) {
        db.upsertProject({
          id: `p${i}`,
          machine_id: "m1",
          name: `proj-${i}`,
          root_path: `/tmp/p${i}`,
          repo_remote: null,
          created_at_ms: 2000 + i,
          updated_at_ms: 2000 + i,
        });
        db.upsertSession({
          id: `s${i}`,
          machine_id: "m1",
          project_id: `p${i}`,
          agent: i === 2 ? "claude-code" : "opencode",
          mode: "tui",
          git_branch: null,
          session_name: null,
          is_subagent: 0,
          parent_session_id: null,
          is_ephemeral: 0,
          started_at_ms: 2000 + i,
          ended_at_ms: null,
          updated_at_ms: 2000 + i,
        });
        db.insertPrompt({
          id: `pr${i}`,
          machine_id: "m1",
          session_id: `s${i}`,
          local_date: "2026-12-21",
          source: "interactive",
          delivery_mode: "normal",
          char_count: 5,
          image_count: 0,
          created_at_ms: 2000 + i,
        });
      }

      const b1 = db.getPendingSyncBatch(2);
      assert.equal(b1.payload.version, 2);
      assert.equal(b1.payload.projects.length, 2);
      assert.equal(b1.payload.sessions.length, 0);
      assert.equal(b1.payload.daily_stats.length, 0);
      db.clearSyncedDirty(b1.acked, 3000);

      const b2 = db.getPendingSyncBatch(2);
      assert.equal(b2.payload.projects.length, 2);
      assert.equal(b2.payload.sessions.length, 2);
      assert.equal(b2.payload.daily_stats.length, 0);
      db.clearSyncedDirty(b2.acked, 3001);

      const b3 = db.getPendingSyncBatch(2);
      assert.equal(b3.payload.projects.length, 0);
      assert.equal(b3.payload.sessions.length, 2);
      assert.equal(b3.payload.daily_stats.length, 4); // 1 row on 2026-12-20 + 3 rows on 2026-12-21
      // Simulate concurrent update to day 2026-12-21 while b3 is in flight: dirty_ver increases, so clearSyncedDirty must keep it!
      db.markDirty("day", "2026-12-21", 3005);
      db.clearSyncedDirty(b3.acked, 3002);
      assert.deepEqual(db.countPendingSyncRows(), { projects: 0, sessions: 0, days: 1 });

      // Mark all dirty forces full replacement resync.
      db.markAllDirtyForSync(4000);
      assert.deepEqual(db.countPendingSyncRows(), { projects: 4, sessions: 4, days: 2 });

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is 100% LLM-invisible and opens zero DB files on factory registration", () => {
    const dir = makeTempDir();
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const harness = new MockPiHarness();
      registerTelemetry(harness.api);

      assert.equal(harness.registeredTools.length, 0);
      assert.equal(harness.sentMessages.length, 0);
      assert.equal(harness.appendedEntries.length, 0);
      assert.ok(harness.commands.has("telemetry"));
      assert.equal(existsSync(join(dir, "telemetry.sqlite")), false);

      // Verify loadConfig picks up dynamic PI_CODING_AGENT_DIR changes too.
      const subDir = join(dir, "override-agent");
      process.env.PI_CODING_AGENT_DIR = subDir;
      const cfg = loadConfig();
      assert.equal(cfg.dbPath, join(subDir, "telemetry.sqlite"));
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports concurrent WAL writes across multiple TelemetryDb handles", () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, "telemetry.sqlite");
      const db1 = new TelemetryDb(dbPath);
      const db2 = new TelemetryDb(dbPath);
      const now = Date.now();

      db1.upsertProject({
        id: "proj-1",
        machine_id: "m1",
        name: "repo",
        root_path: "/tmp/repo",
        repo_remote: null,
        created_at_ms: now,
        updated_at_ms: now,
      });
      db1.upsertSession({
        id: "s1",
        machine_id: "m1",
        project_id: "proj-1",
        mode: "tui",
        git_branch: "main",
        session_name: null,
        is_subagent: 0,
        parent_session_id: null,
        is_ephemeral: 0,
        started_at_ms: now,
        ended_at_ms: null,
        updated_at_ms: now,
      });
      db2.upsertSession({
        id: "s2",
        machine_id: "m1",
        project_id: "proj-1",
        mode: "tui",
        git_branch: "main",
        session_name: null,
        is_subagent: 0,
        parent_session_id: null,
        is_ephemeral: 0,
        started_at_ms: now,
        ended_at_ms: null,
        updated_at_ms: now,
      });

      for (let i = 0; i < 20; i++) {
        db1.insertPrompt({
          id: `p1-${i}`,
          machine_id: "m1",
          session_id: "s1",
          local_date: toLocalDate(now),
          source: "interactive",
          delivery_mode: "normal",
          char_count: 10,
          image_count: 0,
          created_at_ms: now + i,
        });
        db2.insertPrompt({
          id: `p2-${i}`,
          machine_id: "m1",
          session_id: "s2",
          local_date: toLocalDate(now),
          source: "interactive",
          delivery_mode: "normal",
          char_count: 12,
          image_count: 0,
          created_at_ms: now + i,
        });
      }

      const cnt = db1.db.prepare("SELECT COUNT(*) AS cnt FROM prompts").get() as { cnt: number };
      assert.equal(cnt.cnt, 40);

      db1.close();
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("splits active runs across local midnight and excludes nested UI dialog wait intervals", () => {
    const start = new Date(2026, 11, 14, 23, 50, 0, 0).getTime(); // 23:50:00
    const end = new Date(2026, 11, 15, 0, 15, 0, 0).getTime(); // 00:15:00 (+25m)
    const pauseStart = new Date(2026, 11, 14, 23, 55, 0, 0).getTime(); // 23:55:00
    const pauseEnd = new Date(2026, 11, 15, 0, 5, 0, 0).getTime(); // 00:05:00 (5m each day)

    const slices = splitRunAcrossMidnights(start, end, [{ startMs: pauseStart, endMs: pauseEnd }]);
    assert.equal(slices.length, 2);
    assert.equal(slices[0].localDate, "2026-12-14");
    assert.equal(slices[0].uiWaitMs, 5 * 60_000);
    assert.equal(slices[0].activeMs, 5 * 60_000);
    assert.equal(slices[1].localDate, "2026-12-15");
    assert.equal(slices[1].uiWaitMs, 5 * 60_000);
    assert.equal(slices[1].activeMs, 10 * 60_000);
  });

  it("recovers dead-PID running rows on startup while leaving alive PIDs untouched", () => {
    const dir = makeTempDir();
    try {
      const db = new TelemetryDb(join(dir, "telemetry.sqlite"));
      const start = new Date(2026, 11, 14, 10, 0, 0, 0).getTime();
      const hb = start + 120_000;

      db.upsertProject({
        id: "p1",
        machine_id: "m1",
        name: "app",
        root_path: "/tmp/app",
        repo_remote: null,
        created_at_ms: start,
        updated_at_ms: start,
      });
      db.upsertSession({
        id: "s-dead",
        machine_id: "m1",
        project_id: "p1",
        mode: "tui",
        git_branch: null,
        session_name: null,
        is_subagent: 0,
        parent_session_id: null,
        is_ephemeral: 0,
        started_at_ms: start,
        ended_at_ms: null,
        updated_at_ms: start,
      });
      db.upsertSession({
        id: "s-alive",
        machine_id: "m1",
        project_id: "p1",
        mode: "tui",
        git_branch: null,
        session_name: null,
        is_subagent: 0,
        parent_session_id: null,
        is_ephemeral: 0,
        started_at_ms: start,
        ended_at_ms: null,
        updated_at_ms: start,
      });

      db.upsertAgentRun({
        id: "run-dead",
        machine_id: "m1",
        session_id: "s-dead",
        pid: 999991,
        status: "running",
        started_at_ms: start,
        ended_at_ms: null,
        last_heartbeat_ms: hb,
        ui_wait_ms: 20_000,
        active_ms: 0,
        updated_at_ms: hb,
      });
      db.upsertAgentRun({
        id: "run-alive",
        machine_id: "m1",
        session_id: "s-alive",
        pid: 888881,
        status: "running",
        started_at_ms: start,
        ended_at_ms: null,
        last_heartbeat_ms: hb,
        ui_wait_ms: 0,
        active_ms: 0,
        updated_at_ms: hb,
      });

      const recovered = db.recoverCrashedRuns("m1", hb + 60_000, (pid) => pid === 888881);
      assert.equal(recovered, 1);

      const deadRow = db.db.prepare("SELECT status, ended_at_ms, active_ms, ui_wait_ms FROM agent_runs WHERE id = 'run-dead'").get() as any;
      assert.equal(deadRow.status, "crashed");
      assert.equal(deadRow.ended_at_ms, hb);
      assert.equal(deadRow.active_ms, 100_000);
      assert.equal(deadRow.ui_wait_ms, 20_000);

      const aliveRow = db.db.prepare("SELECT status FROM agent_runs WHERE id = 'run-alive'").get() as any;
      assert.equal(aliveRow.status, "running");

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("groups git worktrees and subdirectories under the main repository root", () => {
    const dir = makeTempDir();
    try {
      const repoDir = join(dir, "my-repo");
      const subDir = join(repoDir, "packages", "web");
      const wtDir = join(dir, "my-repo-wt");
      mkdirSync(subDir, { recursive: true });

      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      execFileSync("git", ["commit", "--allow-empty", "-m", "init", "-q"], { cwd: repoDir });
      execFileSync("git", ["worktree", "add", "-q", "-b", "feat/test", wtDir], { cwd: repoDir });

      const pMain = resolveProject(repoDir, "m1");
      const pSub = resolveProject(subDir, "m1");
      const pWt = resolveProject(wtDir, "m1");

      assert.equal(pMain.id, pSub.id);
      assert.equal(pMain.id, pWt.id);
      assert.equal(pMain.name, "my-repo");
      assert.equal(pWt.gitBranch, "feat/test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tracks prompts, models across thinking levels, codemode tools, agent_settled, and subagent dedup", async () => {
    const dir = makeTempDir();
    let now = new Date(2026, 11, 14, 14, 0, 0, 0).getTime();

    try {
      const harness = new MockPiHarness();
      const collector = new TelemetryCollector({
        loadConfigFn: () => makeConfig(dir),
        nowFn: () => now,
      });
      collector.attach(harness.api);
      registerTelemetryCommand(harness.api, collector);

      const usageEntries: SessionEntry[] = [];
      const ctx = harness.makeContext({
        cwd: dir,
        sessionId: "parent-sess",
        entries: usageEntries,
        model: { id: "quber-standard", provider: "quber" },
        thinkingLevel: "high",
      });

      await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

      // Slash commands and !bash must be ignored; normal/steer/followUp prompts must be counted.
      await harness.emit("input", { type: "input", text: "/telemetry today", source: "interactive" }, ctx);
      await harness.emit("input", { type: "input", text: "!ls -la", source: "interactive" }, ctx);
      await harness.emit("input", { type: "input", text: "Fix the bug", source: "interactive" }, ctx);
      await harness.emit(
        "message_end",
        { type: "message_end", message: { role: "user", content: "Fix the bug", timestamp: now } },
        ctx,
      );

      // Bash execution messages & custom messages must NOT count as user prompts.
      await harness.emit(
        "message_end",
        { type: "message_end", message: { role: "bashExecution", command: "ls", timestamp: now } },
        ctx,
      );

      await harness.emit("agent_start", { type: "agent_start" }, ctx);
      now += 10_000;

      // Steer prompt mid-run
      await harness.emit(
        "input",
        { type: "input", text: "Also add tests", source: "interactive", streamingBehavior: "steer" },
        ctx,
      );
      await harness.emit(
        "message_end",
        { type: "message_end", message: { role: "user", content: "Also add tests", timestamp: now } },
        ctx,
      );

      // Two assistant calls routed to the same physical model at different thinking levels.
      // Notice reasoning (20) is subset of output (50) and must NOT be added onto output.
      const res1 = await harness.emit(
        "message_end",
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "quber-standard",
            responseModel: "claude-sonnet-4-5",
            thinkingLevel: "high",
            stopReason: "toolUse",
            usage: makeUsage({ input: 100, output: 50, reasoning: 20, totalTokens: 360 }),
            timestamp: now,
            durationMs: 900,
          },
        },
        ctx,
      );
      assert.equal(res1[0], undefined);

      // Codemode outer tool + nested leaf tool + blocked tool
      await harness.emit(
        "tool_call",
        { type: "tool_call", toolCallId: "cm-1", toolName: "codemode", input: {} },
        ctx,
      );
      await harness.emit(
        "tool_execution_start",
        { type: "tool_execution_start", toolCallId: "cm-1", toolName: "codemode", args: {} },
        ctx,
      );
      await harness.emit(
        "tool_call",
        { type: "tool_call", toolCallId: "cm-1/1", parentToolCallId: "cm-1", toolName: "read", input: {} },
        ctx,
      );
      await harness.emit(
        "tool_execution_start",
        { type: "tool_execution_start", toolCallId: "cm-1/1", parentToolCallId: "cm-1", toolName: "read", args: {} },
        ctx,
      );
      await harness.emit(
        "tool_execution_end",
        {
          type: "tool_execution_end",
          toolCallId: "cm-1/1",
          parentToolCallId: "cm-1",
          toolName: "read",
          result: {},
          isError: false,
          durationMs: 12,
        },
        ctx,
      );
      await harness.emit(
        "tool_execution_end",
        {
          type: "tool_execution_end",
          toolCallId: "cm-1",
          toolName: "codemode",
          result: { usage: makeUsage({ input: 20, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 30 }) },
          isError: false,
          durationMs: 50,
        },
        ctx,
      );

      // Blocked tool: saw tool_call, never saw tool_execution_start, ended with isError + undefined durationMs
      await harness.emit(
        "tool_call",
        { type: "tool_call", toolCallId: "blk-1", toolName: "bash", input: {} },
        ctx,
      );
      await harness.emit(
        "tool_execution_end",
        { type: "tool_execution_end", toolCallId: "blk-1", toolName: "bash", result: {}, isError: true },
        ctx,
      );

      // UI prompt pause for 4 seconds inside the active run
      await harness.emit("ui_prompt_start", { type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm" }, ctx);
      now += 4_000;
      await harness.emit("ui_prompt_end", { type: "ui_prompt_end", reason: "ui_prompt", kind: "confirm" }, ctx);

      // Run does NOT settle on agent_end; only on agent_settled.
      now += 6_000;
      await harness.emit(
        "message_end",
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "quber-standard",
            responseModel: "claude-sonnet-4-5",
            thinkingLevel: "low",
            stopReason: "stop",
            usage: makeUsage({ input: 200, output: 100, reasoning: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 300 }),
            timestamp: now,
          },
        },
        ctx,
      );

      // Simulate compaction usage entry + unseen cache_warm usage entry
      await harness.emit(
        "session_compact",
        {
          type: "session_compact",
          reason: "threshold",
          willRetry: false,
          fromExtension: false,
          compactionEntry: {
            type: "compaction",
            id: "comp-1",
            parentId: null,
            timestamp: new Date(now).toISOString(),
            summary: "summary",
            firstKeptEntryId: "e1",
            tokensBefore: 1000,
            usage: makeUsage({ input: 50, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 70 }),
          },
        },
        ctx,
      );
      usageEntries.push({
        type: "usage",
        id: "u-warm-1",
        parentId: null,
        timestamp: new Date(now).toISOString(),
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: makeUsage({ input: 10, output: 0, cacheRead: 100, cacheWrite: 0, reasoning: 0, totalTokens: 110 }),
      });

      await harness.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);

      // Simulate child subagent session running for parent-sess, plus parent appendUsage({ kind: 'subagent' })
      const prevChild = process.env.PI_SUBAGENT_CHILD;
      const prevParent = process.env.PI_SUBAGENT_PARENT_SESSION;
      process.env.PI_SUBAGENT_CHILD = "1";
      process.env.PI_SUBAGENT_PARENT_SESSION = "parent-sess";
      try {
        const subHarness = new MockPiHarness();
        const subCollector = new TelemetryCollector({
          loadConfigFn: () => makeConfig(dir),
          nowFn: () => now,
        });
        subCollector.attach(subHarness.api);
        const subCtx = subHarness.makeContext({ cwd: dir, sessionId: "child-sess-1" });
        await subHarness.emit("session_start", { type: "session_start", reason: "startup" }, subCtx);
        await subHarness.emit(
          "message_end",
          {
            type: "message_end",
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              thinkingLevel: "medium",
              stopReason: "stop",
              usage: makeUsage({ input: 40, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 50 }),
              timestamp: now,
            },
          },
          subCtx,
        );
        await subHarness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, subCtx);
      } finally {
        if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
        else process.env.PI_SUBAGENT_CHILD = prevChild;
        if (prevParent === undefined) delete process.env.PI_SUBAGENT_PARENT_SESSION;
        else process.env.PI_SUBAGENT_PARENT_SESSION = prevParent;
      }

      // Parent receives duplicate subagent usage entry; must be marked deduped = 1.
      usageEntries.push({
        type: "usage",
        id: "u-sub-dup",
        parentId: null,
        timestamp: new Date(now).toISOString(),
        kind: "subagent",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage: makeUsage({ input: 40, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 50 }),
      });
      await harness.emit("turn_end", { type: "turn_end", turnIndex: 1, message: {}, toolResults: [] }, ctx);

      const db = collector.getDb()!;
      const summary = getPeriodSummary(db, "today", now);
      assert.equal(summary.prompts, 2); // normal + steer
      assert.equal(summary.activeMs, 16_000); // 20s total minus 4s UI wait
      assert.equal(summary.uiWaitMs, 4_000);
      assert.equal(summary.toolCalls, 3); // codemode + read + bash(blocked)
      assert.equal(summary.toolLeafCalls, 2); // read + bash(blocked); codemode wrapper excluded
      assert.equal(summary.toolErrors, 1);

      const models = getModelsBreakdown(db);
      const sonnet = models.find((m) => m.modelId === "claude-sonnet-4-5");
      assert.ok(sonnet);
      // 360 + 300 + 110 (cache_warm) + 50 (child subagent), excluding u-sub-dup!
      assert.equal(sonnet.totalTokens, 820);
      // Output tokens: 50 + 100 + 0 + 10 = 160 (reasoning never added!)
      assert.equal(sonnet.outputTokens, 160);
      assert.equal(sonnet.reasoningTokens, 50);

      const tools = getToolsBreakdown(db);
      assert.equal(tools.totals.leafCalls, 2);
      assert.equal(tools.totals.nestedCalls, 1);
      assert.equal(tools.totals.blocked, 1);

      // Run /telemetry today and verify output arrives via ui.notify without leaking to LLM.
      await harness.commands.get("telemetry").handler("today", ctx);
      assert.equal(harness.notifications.length, 1);
      assert.match(harness.notifications[0].message, /Agent Telemetry · Today/);

      await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("syncs dirty v2 rollups, respects backoff, and rejects legacy v1 ingest responses", async () => {
    const dir = makeTempDir();
    const now = Date.now();
    try {
      const harness = new MockPiHarness();
      const receivedBatches: any[] = [];
      let mode: "503" | "legacy" | "ok" = "503";
      let httpCalls = 0;

      const collector = new TelemetryCollector({
        loadConfigFn: () =>
          makeConfig(dir, {
            syncEnabled: true,
            syncUrl: "https://telemetry.example.workers.dev",
            syncToken: "secret-token",
            syncBatchSize: 10,
          }),
        nowFn: () => now,
        fetchImpl: async (_url, init) => {
          httpCalls += 1;
          assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer secret-token");
          if (mode === "503") {
            return new Response("upstream error", { status: 503 });
          }
          if (mode === "legacy") {
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          receivedBatches.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ ok: true, version: 2 }), { status: 200 });
        },
      });
      collector.attach(harness.api);

      const ctx = harness.makeContext({ cwd: dir, sessionId: "sync-sess-1" });
      await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
      await harness.emit("input", { type: "input", text: "Hello", source: "interactive" }, ctx);
      await harness.emit(
        "message_end",
        { type: "message_end", message: { role: "user", content: "Hello", timestamp: now } },
        ctx,
      );

      // First attempt fails with 503 -> dirty rows remain and backoff is set.
      const errRes = await collector.getSyncer().syncNow();
      assert.equal(errRes.status, "error");
      assert.equal(httpCalls, 1);
      assert.equal(receivedBatches.length, 0);

      // Background call during backoff skips HTTP.
      const backoffRes = await collector.getSyncer().syncNow(10, { respectBackoff: true });
      assert.equal(backoffRes.status, "backoff");
      assert.equal(httpCalls, 1);

      // Forced call against legacy Worker without version: 2 must fail and preserve sync_dirty.
      mode = "legacy";
      const legacyRes = await collector.getSyncer().syncNow();
      assert.equal(legacyRes.status, "error");
      assert.match(legacyRes.error ?? "", /rollup ingest v2/i);
      assert.deepEqual(collector.getDb()!.countPendingSyncRows(), { projects: 1, sessions: 1, days: 1 });

      // Forced call against v2 Worker succeeds -> emits rollup payload and clears sync_dirty.
      mode = "ok";
      const okRes = await collector.getSyncer().syncNow();
      assert.equal(okRes.status, "synced");
      assert.equal(receivedBatches.length, 1);
      assert.equal(receivedBatches[0].version, 2);
      assert.equal(receivedBatches[0].projects.length, 1);
      assert.equal(receivedBatches[0].sessions.length, 1);
      assert.equal(receivedBatches[0].sessions[0].prompts_count, 1);
      assert.equal(receivedBatches[0].daily_stats.length, 1);
      assert.equal(receivedBatches[0].daily_stats[0].prompts, 1);
      assert.equal(receivedBatches[0].session_days.length, 1);
      assert.deepEqual(collector.getDb()!.countPendingSyncRows(), { projects: 0, sessions: 0, days: 0 });

      // Next attempt reports up_to_date.
      const upToDate = await collector.getSyncer().syncNow();
      assert.equal(upToDate.status, "up_to_date");

      await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies DeepSeek 2x weekday UTC peak multiplier for live opencode-go calls without provider cost", async () => {
    const dir = makeTempDir();
    try {
      const peakTs = Date.UTC(2026, 11, 17, 9, 30, 0); // Thu 09:30 UTC (peak 2x)
      const offPeakTs = Date.UTC(2026, 11, 17, 10, 30, 0); // Thu 10:30 UTC (off-peak 1x)
      let now = peakTs;

      const harness = new MockPiHarness();
      const collector = new TelemetryCollector({
        loadConfigFn: () => makeConfig(dir),
        nowFn: () => now,
      });
      collector.attach(harness.api);

      const ctx = harness.makeContext({ cwd: dir, sessionId: "pi-peak-test" });
      await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

      // Peak hour without totalFromProvider -> doubled (0.001 -> 0.002).
      await harness.emit(
        "message_end",
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "opencode-go",
            model: "deepseek-v4.1-flash",
            stopReason: "stop",
            usage: {
              input: 1000,
              output: 100,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 1100,
              cost: { input: 0.0004, output: 0.0006, cacheRead: 0, cacheWrite: 0, total: 0.001, totalFromProvider: false },
            },
            timestamp: peakTs,
          },
        },
        ctx,
      );

      // Peak hour WITH totalFromProvider: true -> left unchanged (0.001).
      await harness.emit(
        "message_end",
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "opencode-go",
            model: "deepseek-v4.1-flash",
            stopReason: "stop",
            usage: {
              input: 1000,
              output: 100,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 1100,
              cost: { input: 0.0004, output: 0.0006, cacheRead: 0, cacheWrite: 0, total: 0.001, totalFromProvider: true },
            },
            timestamp: peakTs + 1000,
          },
        },
        ctx,
      );

      // Off-peak hour without totalFromProvider -> left at 1x (0.001).
      now = offPeakTs;
      await harness.emit(
        "message_end",
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "opencode-go",
            model: "deepseek-v4.1-flash",
            stopReason: "stop",
            usage: {
              input: 1000,
              output: 100,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 1100,
              cost: { input: 0.0004, output: 0.0006, cacheRead: 0, cacheWrite: 0, total: 0.001, totalFromProvider: false },
            },
            timestamp: offPeakTs,
          },
        },
        ctx,
      );

      const rows = collector
        .getDb()!
        .db.prepare("SELECT created_at_ms, cost_total, cost_from_provider FROM llm_calls ORDER BY created_at_ms ASC")
        .all() as Array<{ created_at_ms: number; cost_total: number; cost_from_provider: number }>;
      assert.equal(rows.length, 3);
      assert.ok(Math.abs(rows[0].cost_total - 0.002) < 1e-9, `expected peak 2x 0.002, got ${rows[0].cost_total}`);
      assert.ok(Math.abs(rows[1].cost_total - 0.001) < 1e-9, `expected provider 0.001, got ${rows[1].cost_total}`);
      assert.ok(Math.abs(rows[2].cost_total - 0.001) < 1e-9, `expected off-peak 0.001, got ${rows[2].cost_total}`);

      await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures in-process pi-subagents child sessions with namespaced ids and parent dedup", async () => {
    const dir = makeTempDir();
    const now = new Date(2026, 11, 27, 10, 0, 0, 0).getTime();
    try {
      const parentId = "11111111-1111-4111-8111-111111111111";
      const parentFile = join(dir, `2026-12-27T10-00-00-000Z_${parentId}.jsonl`);
      const childFile = join(dirname(parentFile), basename(parentFile, ".jsonl"), "children", "sa-1.jsonl");
      const parentEntries: SessionEntry[] = [
        {
          type: "usage",
          id: "u-parent-sub",
          parentId: null,
          timestamp: new Date(now).toISOString(),
          kind: "subagent",
          provider: "opencode-go",
          model: "deepseek-v4.1-flash",
          usage: makeUsage({ input: 50, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 60 }),
        },
      ];

      const parentHarness = new MockPiHarness();
      const parentCollector = new TelemetryCollector({ loadConfigFn: () => makeConfig(dir), nowFn: () => now });
      parentCollector.attach(parentHarness.api);
      const parentCtx = parentHarness.makeContext({
        cwd: dir,
        sessionId: parentId,
        sessionFile: parentFile,
        entries: parentEntries,
      });
      await parentHarness.emit("session_start", { type: "session_start", reason: "startup" }, parentCtx);

      // In-process child: no PI_SUBAGENT_* env; header.parentSession + children/ layout identify it.
      const childHarness = new MockPiHarness();
      const childCollector = new TelemetryCollector({ loadConfigFn: () => makeConfig(dir), nowFn: () => now });
      childCollector.attach(childHarness.api);
      const childCtx = childHarness.makeContext({
        cwd: dir,
        sessionId: "sa-1",
        sessionFile: childFile,
        parentSession: parentFile,
        mode: "print",
      });
      await childHarness.emit("session_start", { type: "session_start", reason: "startup" }, childCtx);
      await childHarness.emit(
        "message_end",
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "opencode-go",
            model: "deepseek-v4.1-flash",
            stopReason: "stop",
            usage: makeUsage({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 120 }),
            timestamp: now,
          },
        },
        childCtx,
      );

      const db = parentCollector.getDb()!;
      const childRow = db.db
        .prepare("SELECT id, is_subagent, parent_session_id FROM sessions WHERE id = ?")
        .get(`${parentId}:sub:sa-1`) as { id: string; is_subagent: number; parent_session_id: string };
      assert.equal(childRow.is_subagent, 1);
      assert.equal(childRow.parent_session_id, parentId);

      const usageRow = db.db
        .prepare("SELECT deduped FROM llm_calls WHERE session_id = ? AND source = 'usage_entry:subagent'")
        .get(parentId) as { deduped: number };
      assert.equal(usageRow.deduped, 1, "child assistant call should dedupe parent usage entry");

      // Late usage entries appended to the parent are picked up on message_end.
      parentEntries.push({
        type: "usage",
        id: "u-parent-warm",
        parentId: null,
        timestamp: new Date(now + 1000).toISOString(),
        kind: "cache_warm",
        provider: "opencode-go",
        model: "deepseek-v4.1-flash",
        usage: makeUsage({ input: 0, output: 0, cacheRead: 40, cacheWrite: 0, reasoning: 0, totalTokens: 40 }),
      });
      await parentHarness.emit(
        "message_end",
        { type: "message_end", message: { role: "user", content: "wake", timestamp: now + 1000 } },
        parentCtx,
      );
      const warmRow = db.db
        .prepare("SELECT COUNT(*) AS c FROM llm_calls WHERE session_id = ? AND source = 'usage_entry:cache_warm'")
        .get(parentId) as { c: number };
      assert.equal(warmRow.c, 1);

      await childHarness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, childCtx);
      await parentHarness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, parentCtx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
