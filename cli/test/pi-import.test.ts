import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const CLI_BIN = fileURLToPath(new URL("../bin/agent-telemetry", import.meta.url));

function usage(input: number, output: number, costTotal = 0.01) {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: input + output,
    cost: { input: costTotal / 2, output: costTotal / 2, cacheRead: 0, cacheWrite: 0, total: costTotal },
  };
}

function writeJsonl(path: string, rows: unknown[]): void {
  writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

describe("Pi import CLI wiring", () => {
  it("imports Pi sessions and incrementally refreshes backfill-owned sessions unless --no-refresh", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-telemetry-pi-import-"));
    try {
      const agentDir = join(dir, "agent");
      const projDir = join(dir, "proj");
      const sessionsDir = join(agentDir, "sessions", "--proj--");
      mkdirSync(sessionsDir, { recursive: true });
      mkdirSync(projDir, { recursive: true });
      writeFileSync(
        join(agentDir, "telemetry.json"),
        JSON.stringify({ enabled: true, syncEnabled: false, machineId: "cli-test-machine" }),
      );

      const parentId = "33333333-3333-4333-8333-333333333333";
      const t0 = new Date(2026, 11, 27, 11, 0, 0, 0).getTime();
      const parentPath = join(sessionsDir, `2026-12-27T11-00-00-000Z_${parentId}.jsonl`);
      const childPath = join(sessionsDir, "2026-12-27T11-00-00-000Z_33333333-3333-4333-8333-333333333333", "children", "sa-1.jsonl");
      mkdirSync(join(sessionsDir, "2026-12-27T11-00-00-000Z_33333333-3333-4333-8333-333333333333", "children"), {
        recursive: true,
      });
      writeJsonl(parentPath, [
        { type: "session", version: 3, id: parentId, timestamp: new Date(t0).toISOString(), cwd: projDir },
        {
          type: "message",
          id: "p-u",
          parentId: null,
          timestamp: new Date(t0).toISOString(),
          message: { role: "user", content: "hello", timestamp: t0 },
        },
      ]);
      writeJsonl(childPath, [
        {
          type: "session",
          version: 3,
          id: "sa-1",
          timestamp: new Date(t0 + 1000).toISOString(),
          cwd: projDir,
          parentSession: parentPath,
        },
        {
          type: "message",
          id: "c-a1",
          parentId: null,
          timestamp: new Date(t0 + 2000).toISOString(),
          message: {
            role: "assistant",
            provider: "opencode-go",
            model: "deepseek-v4.1-flash",
            stopReason: "stop",
            usage: usage(100, 20, 0.02),
            timestamp: t0 + 2000,
          },
        },
      ]);

      const env = {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        AGENT_TELEMETRY_SYNC_ENABLED: "false",
      };
      const run = (...args: string[]) =>
        JSON.parse(execFileSync(CLI_BIN, ["import", "pi", ...args], { env, encoding: "utf8" })) as any;

      const first = run();
      assert.equal(first.pi.importedSessions, 2);
      assert.equal(first.pi.subagentSessions, 1);

      const dbPath = join(agentDir, "telemetry.sqlite");
      const readCallCount = () => {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          return (
            db
              .prepare("SELECT COUNT(*) AS c FROM llm_calls WHERE session_id = ?")
              .get(`${parentId}:sub:sa-1`) as { c: number }
          ).c;
        } finally {
          db.close();
        }
      };
      assert.equal(readCallCount(), 1);

      // Append another child call; default import refreshes backfill-owned sessions.
      writeJsonl(childPath, [
        {
          type: "session",
          version: 3,
          id: "sa-1",
          timestamp: new Date(t0 + 1000).toISOString(),
          cwd: projDir,
          parentSession: parentPath,
        },
        {
          type: "message",
          id: "c-a1",
          parentId: null,
          timestamp: new Date(t0 + 2000).toISOString(),
          message: {
            role: "assistant",
            provider: "opencode-go",
            model: "deepseek-v4.1-flash",
            stopReason: "stop",
            usage: usage(100, 20, 0.02),
            timestamp: t0 + 2000,
          },
        },
        {
          type: "message",
          id: "c-a2",
          parentId: "c-a1",
          timestamp: new Date(t0 + 3000).toISOString(),
          message: {
            role: "assistant",
            provider: "opencode-go",
            model: "deepseek-v4.1-flash",
            stopReason: "stop",
            usage: usage(50, 10, 0.01),
            timestamp: t0 + 3000,
          },
        },
      ]);

      const noRefresh = run("--no-refresh");
      assert.equal(noRefresh.pi.refreshedSessions, 0);
      assert.equal(readCallCount(), 1);

      const refreshed = run();
      assert.equal(refreshed.pi.refreshedSessions, 1);
      assert.equal(readCallCount(), 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
