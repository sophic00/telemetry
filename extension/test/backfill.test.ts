import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { backfillSessions } from "../src/backfill.ts";
import { TelemetryDb } from "../src/db.ts";
import { getModelsBreakdown, getToolsBreakdown } from "../src/queries.ts";

function makeTempDir(prefix = "pi-backfill-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function usage(input: number, output: number, reasoning = 0, costTotal = 0.01) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning,
    totalTokens: input + output,
    cost: {
      input: costTotal * 0.4,
      output: costTotal * 0.6,
      cacheRead: 0,
      cacheWrite: 0,
      total: costTotal,
      totalFromProvider: true,
    },
  };
}

function writeJsonl(filePath: string, rows: unknown[]): void {
  writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

describe("Pi Telemetry History Backfill", () => {
  it("imports sessions, deduplicates forks, tags subagents, skips existing DB sessions and non-session jsonls, handles bare CR, and streams tar.zst archives idempotently", async () => {
    const dir = makeTempDir();
    try {
      const sessionsDir = join(dir, "sessions");
      const projDir = join(dir, "proj");
      const archiveDir = join(dir, "archive");
      const archiveStage = join(dir, "archive-stage");
      const dbPath = join(dir, "telemetry.sqlite");
      mkdirSync(join(sessionsDir, "--proj--", "subagent-artifacts"), { recursive: true });
      mkdirSync(projDir, { recursive: true });
      mkdirSync(archiveDir, { recursive: true });
      mkdirSync(join(archiveStage, "sub"), { recursive: true });

      // Seed one live session already in SQLite; backfill must skip it completely.
      const seedDb = new TelemetryDb(dbPath);
      const t0 = new Date(2026, 10, 10, 10, 0, 0, 0).getTime();
      seedDb.upsertProject({
        id: "proj-live",
        machine_id: "m1",
        name: "proj",
        root_path: projDir,
        repo_remote: null,
        created_at_ms: t0,
        updated_at_ms: t0,
      });
      seedDb.upsertSession({
        id: "live-sess-1",
        machine_id: "m1",
        project_id: "proj-live",
        mode: "tui",
        git_branch: null,
        session_name: "live",
        is_subagent: 0,
        parent_session_id: null,
        is_ephemeral: 0,
        started_at_ms: t0,
        ended_at_ms: t0 + 5_000,
        updated_at_ms: t0 + 5_000,
      });
      seedDb.insertPrompt({
        id: "live-random-prompt-uuid",
        machine_id: "m1",
        session_id: "live-sess-1",
        local_date: "2026-11-10",
        source: "interactive",
        delivery_mode: "normal",
        char_count: 5,
        image_count: 0,
        created_at_ms: t0,
      });
      seedDb.close();

      writeJsonl(join(sessionsDir, "--proj--", "2026-11-10T04-30-00-000Z_live-sess-1.jsonl"), [
        { type: "session", version: 3, id: "live-sess-1", timestamp: new Date(t0).toISOString(), cwd: projDir },
        {
          type: "message",
          id: "u-live",
          parentId: null,
          timestamp: new Date(t0).toISOString(),
          message: { role: "user", content: "hello", timestamp: t0 },
        },
        {
          type: "message",
          id: "a-live",
          parentId: "u-live",
          timestamp: new Date(t0 + 1000).toISOString(),
          message: {
            role: "assistant",
            provider: "p",
            model: "m",
            thinkingLevel: "high",
            stopReason: "stop",
            usage: usage(10, 5),
            durationMs: 1000,
            timestamp: t0,
          },
        },
      ]);

      // Parent session with midnight-crossing run, compaction usage, toolResult usage, and bare \r inside text.
      const pStart = new Date(2026, 9, 20, 23, 55, 0, 0).getTime();
      const pEnd = new Date(2026, 9, 21, 0, 5, 0, 0).getTime();
      const parentPath = join(
        sessionsDir,
        "--proj--",
        "2026-10-20T18-25-00-000Z_00000000-0000-0000-0000-000000000001.jsonl",
      );
      const sharedUser = {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: new Date(pStart).toISOString(),
        message: { role: "user", content: "Line1\rLine2", timestamp: pStart },
      };
      const sharedAssistant = {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: new Date(pStart + 2_000).toISOString(),
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          responseId: "resp-shared-1",
          thinkingLevel: "high",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "tc-1", name: "bash" }],
          usage: usage(100, 50, 20, 0.05),
          durationMs: 2_000,
          timestamp: pStart,
        },
      };
      writeJsonl(parentPath, [
        {
          type: "session",
          version: 3,
          id: "00000000-0000-0000-0000-000000000001",
          timestamp: new Date(pStart).toISOString(),
          cwd: projDir,
        },
        { type: "session_info", id: "si1", parentId: null, timestamp: new Date(pStart).toISOString(), name: "Parent" },
        sharedUser,
        sharedAssistant,
        {
          type: "message",
          id: "tr1",
          parentId: "a1",
          timestamp: new Date(pEnd).toISOString(),
          message: {
            role: "toolResult",
            toolCallId: "tc-1",
            toolName: "bash",
            isError: false,
            durationMs: 500,
            usage: usage(10, 5, 0, 0.005),
            timestamp: pEnd,
          },
        },
        {
          type: "compaction",
          id: "cmp1",
          parentId: "tr1",
          timestamp: new Date(pEnd).toISOString(),
          tokensBefore: 12345,
          usage: usage(40, 10, 0, 0.01),
        },
      ]);

      // Forked child copying parent's entry IDs + adding one new assistant call.
      const forkPath = join(
        sessionsDir,
        "--proj--",
        "2026-10-21T00-00-00-000Z_00000000-0000-0000-0000-000000000002.jsonl",
      );
      writeJsonl(forkPath, [
        {
          type: "session",
          version: 3,
          id: "00000000-0000-0000-0000-000000000002",
          timestamp: new Date(pEnd + 1000).toISOString(),
          cwd: projDir,
          parentSession: parentPath,
        },
        sharedUser,
        sharedAssistant,
        {
          type: "message",
          id: "a2-fork",
          parentId: "a1",
          timestamp: new Date(pEnd + 3000).toISOString(),
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            responseId: "resp-fork-new",
            thinkingLevel: "low",
            stopReason: "stop",
            usage: usage(20, 10, 0, 0.02),
            durationMs: 1000,
            timestamp: pEnd + 2000,
          },
        },
      ]);

      // Nested fork (child of fork) must also inherit grandparent entry IDs.
      const nestedForkPath = join(
        sessionsDir,
        "--proj--",
        "2026-10-21T00-05-00-000Z_00000000-0000-0000-0000-000000000003.jsonl",
      );
      writeJsonl(nestedForkPath, [
        {
          type: "session",
          version: 3,
          id: "00000000-0000-0000-0000-000000000003",
          timestamp: new Date(pEnd + 5000).toISOString(),
          cwd: projDir,
          parentSession: forkPath,
        },
        sharedUser,
        sharedAssistant,
      ]);

      // Non-fork subagent session referenced by a non-UUID path (`run-0/session.jsonl`).
      const subParentPath = join(sessionsDir, "--proj--", "run-0", "session.jsonl");
      mkdirSync(join(sessionsDir, "--proj--", "run-0"), { recursive: true });
      writeJsonl(subParentPath, [
        { type: "session", version: 3, id: "sub-parent-uuid", timestamp: new Date(pStart).toISOString(), cwd: projDir },
      ]);
      writeJsonl(
        join(sessionsDir, "--proj--", "2026-10-21T01-00-00-000Z_00000000-0000-0000-0000-000000000004.jsonl"),
        [
          {
            type: "session",
            version: 3,
            id: "00000000-0000-0000-0000-000000000004",
            timestamp: new Date(pEnd + 10_000).toISOString(),
            cwd: projDir,
            parentSession: subParentPath,
          },
          {
            type: "message",
            id: "sub-u1",
            parentId: null,
            timestamp: new Date(pEnd + 10_000).toISOString(),
            message: { role: "user", content: "Task: do stuff", timestamp: pEnd + 10_000 },
          },
          {
            type: "message",
            id: "sub-a1",
            parentId: "sub-u1",
            timestamp: new Date(pEnd + 12_000).toISOString(),
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              thinkingLevel: "medium",
              stopReason: "stop",
              usage: usage(30, 15, 5, 0.03),
              durationMs: 2_000,
              timestamp: pEnd + 10_000,
            },
          },
        ],
      );

      // Non-session subagent-artifacts transcript must be ignored.
      writeJsonl(join(sessionsDir, "--proj--", "subagent-artifacts", "abc_general_transcript.jsonl"), [
        { version: 1, recordType: "message", timestamp: new Date(pStart).toISOString(), message: { role: "assistant", usage: usage(999, 999) } },
      ]);

      // Archived session inside .tar.zst.
      const archMember = join(archiveStage, "sub", "arch.jsonl");
      writeJsonl(archMember, [
        { type: "session", version: 3, id: "arch-sess-1", timestamp: new Date(pStart - 86_400_000).toISOString(), cwd: projDir },
        {
          type: "message",
          id: "arch-u1",
          parentId: null,
          timestamp: new Date(pStart - 86_400_000).toISOString(),
          message: { role: "user", content: "archived prompt", timestamp: pStart - 86_400_000 },
        },
        {
          type: "message",
          id: "arch-a1",
          parentId: "arch-u1",
          timestamp: new Date(pStart - 86_400_000 + 3_000).toISOString(),
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            thinkingLevel: "high",
            stopReason: "stop",
            usage: usage(50, 25, 0, 0.04),
            durationMs: 3_000,
            timestamp: pStart - 86_400_000,
          },
        },
      ]);
      execFileSync("tar", ["--zstd", "-cf", join(archiveDir, "old.tar.zst"), "-C", archiveStage, "sub/arch.jsonl"]);

      // Dry run must not write rows.
      const dry = await backfillSessions({ dbPath, machineId: "m1", sessionsDir, archiveDir, dryRun: true });
      assert.equal(dry.skippedExistingSessions, 1);
      assert.equal(dry.skippedNonSessionJsonls, 1);
      assert.equal(dry.archivedFilesFound, 1);
      assert.equal(dry.importedSessions, 6); // parent + fork + nestedFork + subParent + subagent + archive
      assert.equal(dry.forkedSessions, 2);
      assert.equal(dry.subagentSessions, 1);
      assert.equal(dry.dedupedForkEntries, 4);

      const first = await backfillSessions({ dbPath, machineId: "m1", sessionsDir, archiveDir });
      assert.equal(first.importedSessions, 6);
      assert.equal(first.badLines, 0);

      // Second run must be completely idempotent.
      const second = await backfillSessions({ dbPath, machineId: "m1", sessionsDir, archiveDir });
      assert.equal(second.importedSessions, 0);
      assert.equal(second.skippedExistingSessions, 7);

      const db = new TelemetryDb(dbPath);
      try {
        const counts = {
          sessions: (db.db.prepare("SELECT COUNT(*) c FROM sessions").get() as { c: number }).c,
          prompts: (db.db.prepare("SELECT COUNT(*) c FROM prompts").get() as { c: number }).c,
          llmCalls: (db.db.prepare("SELECT COUNT(*) c FROM llm_calls").get() as { c: number }).c,
          toolCalls: (db.db.prepare("SELECT COUNT(*) c FROM tool_calls").get() as { c: number }).c,
          events: (db.db.prepare("SELECT COUNT(*) c FROM telemetry_events").get() as { c: number }).c,
          slices: (db.db.prepare("SELECT COUNT(*) c FROM agent_run_daily_slices").get() as { c: number }).c,
        };
        assert.equal(counts.sessions, 7);
        assert.equal(counts.prompts, 4); // live + parent + subagent + archive (forks deduped!)
        assert.equal(counts.llmCalls, 6); // parent(assistant + toolResult + compaction) + fork(new) + subagent + archive
        assert.equal(counts.toolCalls, 1);
        assert.equal(counts.events, 1);
        assert.equal(counts.slices, 5); // parent split into 2 days + fork(1) + subagent(1) + archive(1)

        const subRow = db.db
          .prepare("SELECT is_subagent, parent_session_id FROM sessions WHERE id = ?")
          .get("00000000-0000-0000-0000-000000000004") as { is_subagent: number; parent_session_id: string };
        assert.equal(subRow.is_subagent, 1);
        assert.equal(subRow.parent_session_id, "sub-parent-uuid");

        const forkRow = db.db
          .prepare("SELECT is_subagent, parent_session_id FROM sessions WHERE id = ?")
          .get("00000000-0000-0000-0000-000000000002") as { is_subagent: number; parent_session_id: string };
        assert.equal(forkRow.is_subagent, 0);
        assert.equal(forkRow.parent_session_id, "00000000-0000-0000-0000-000000000001");

        const models = getModelsBreakdown(db);
        assert.equal(models.length, 1);
        // Output tokens must never add reasoning tokens on top: 50 + 5 + 10 + 10 + 15 + 25 = 115
        assert.equal(models[0].outputTokens, 115);
        assert.equal(models[0].reasoningTokens, 25);

        const tools = getToolsBreakdown(db);
        assert.equal(tools.totals.totalCalls, 1);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
