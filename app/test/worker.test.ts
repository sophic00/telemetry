import { applyD1Migrations, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const AUTH_HEADERS = {
  Authorization: "Bearer test-ingest-token",
  "Content-Type": "application/json",
};

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

describe("Pi Telemetry Worker & D1", () => {
  beforeAll(async () => {
    const migrations = Reflect.get(env, "TEST_MIGRATIONS") as Array<{ name: string; queries: string[] }>;
    await applyD1Migrations(env.DB, migrations);
  });

  it("serves /api/health", async () => {
    const res = await SELF.fetch("https://example.com/api/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, service: "pi-telemetry" });
  });

  it("rejects unauthorized /api/ingest requests", async () => {
    const missing = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(401);

    const wrong = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(wrong.status).toBe(401);
  });

  it("ingests batches idempotently, respects updated_at_ms monotonicity, and aggregates stats cleanly", async () => {
    const today = todayUtc();
    const now = Date.now();

    const batch = {
      projects: [
        {
          id: "proj-alpha",
          machine_id: "m1",
          name: "telemetry",
          root_path: "/home/u/work/telemetry",
          repo_remote: "https://github.com/u/telemetry",
          created_at_ms: now - 10_000,
          updated_at_ms: now - 5_000,
        },
      ],
      sessions: [
        {
          id: "sess-1",
          machine_id: "m1",
          project_id: "proj-alpha",
          mode: "tui",
          git_branch: "main",
          session_name: "Initial build",
          is_subagent: 0,
          parent_session_id: null,
          is_ephemeral: 0,
          started_at_ms: now - 10_000,
          ended_at_ms: null,
          updated_at_ms: now - 5_000,
        },
      ],
      agent_runs: [
        {
          id: "run-1",
          machine_id: "m1",
          session_id: "sess-1",
          pid: 1234,
          status: "completed",
          started_at_ms: now - 10_000,
          ended_at_ms: now - 2_000,
          last_heartbeat_ms: now - 2_000,
          ui_wait_ms: 2_000,
          active_ms: 6_000,
          updated_at_ms: now - 2_000,
        },
      ],
      agent_run_daily_slices: [
        {
          run_id: "run-1",
          local_date: today,
          machine_id: "m1",
          session_id: "sess-1",
          active_ms: 6_000,
          ui_wait_ms: 2_000,
          updated_at_ms: now - 2_000,
        },
      ],
      prompts: [
        {
          id: "pr-1",
          machine_id: "m1",
          session_id: "sess-1",
          local_date: today,
          source: "interactive",
          delivery_mode: "normal",
          char_count: 42,
          image_count: 0,
          created_at_ms: now - 9_000,
        },
      ],
      llm_calls: [
        {
          id: "llm-1",
          machine_id: "m1",
          session_id: "sess-1",
          local_date: today,
          source: "assistant",
          provider: "anthropic",
          model_id: "claude-sonnet-4-5",
          selected_model: "quber-standard",
          thinking_level: "high",
          stop_reason: "toolUse",
          input_tokens: 100,
          output_tokens: 60,
          cache_read_tokens: 300,
          cache_write_tokens: 20,
          reasoning_tokens: 25,
          total_tokens: 480,
          cost_input: 0.001,
          cost_output: 0.002,
          cost_cache_read: 0.0003,
          cost_cache_write: 0.0001,
          cost_total: 0.0034,
          cost_from_provider: 0,
          duration_ms: 850,
          deduped: 0,
          created_at_ms: now - 8_000,
        },
        {
          id: "llm-2-low",
          machine_id: "m1",
          session_id: "sess-1",
          local_date: today,
          source: "assistant",
          provider: "anthropic",
          model_id: "claude-sonnet-4-5",
          selected_model: "quber-standard",
          thinking_level: "low",
          stop_reason: "stop",
          input_tokens: 200,
          output_tokens: 40,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 10,
          total_tokens: 240,
          cost_input: 0.002,
          cost_output: 0.001,
          cost_cache_read: 0,
          cost_cache_write: 0,
          cost_total: 0.003,
          cost_from_provider: 0,
          duration_ms: 400,
          deduped: 0,
          created_at_ms: now - 4_000,
        },
        {
          id: "llm-3-dup",
          machine_id: "m1",
          session_id: "sess-1",
          local_date: today,
          source: "usage_entry:subagent",
          provider: "anthropic",
          model_id: "claude-sonnet-4-5",
          thinking_level: null,
          stop_reason: null,
          input_tokens: 999,
          output_tokens: 999,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 1998,
          cost_total: 9.99,
          deduped: 1,
          created_at_ms: now - 3_000,
        },
      ],
      tool_calls: [
        {
          id: "sess-1:tc-cm",
          machine_id: "m1",
          session_id: "sess-1",
          local_date: today,
          tool_call_id: "tc-cm",
          parent_tool_call_id: null,
          tool_name: "codemode",
          duration_ms: 80,
          is_error: 0,
          blocked: 0,
          created_at_ms: now - 7_000,
        },
        {
          id: "sess-1:tc-cm/1",
          machine_id: "m1",
          session_id: "sess-1",
          local_date: today,
          tool_call_id: "tc-cm/1",
          parent_tool_call_id: "tc-cm",
          tool_name: "read",
          duration_ms: 15,
          is_error: 0,
          blocked: 0,
          created_at_ms: now - 6_500,
        },
      ],
      telemetry_events: [],
    };

    const res1 = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(batch),
    });
    expect(res1.status).toBe(200);

    // Duplicate replay must be idempotent, and stale session update must NOT overwrite newer ended_at_ms.
    const newerSessionRes = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        sessions: [
          {
            ...batch.sessions[0],
            ended_at_ms: now,
            updated_at_ms: now,
          },
        ],
      }),
    });
    expect(newerSessionRes.status).toBe(200);

    const staleReplayRes = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        ...batch,
        sessions: [
          {
            ...batch.sessions[0],
            session_name: "Stale Name",
            updated_at_ms: now - 9_000,
          },
        ],
      }),
    });
    expect(staleReplayRes.status).toBe(200);

    const summaryRes = await SELF.fetch("https://example.com/api/stats/summary?range=today");
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as any;
    expect(summary.totals.prompts).toBe(1);
    expect(summary.totals.totalTokens).toBe(720); // deduped=1 excluded
    expect(summary.totals.outputTokens).toBe(100);
    expect(summary.totals.reasoningTokens).toBe(35);
    expect(summary.totals.activeMs).toBe(6_000);
    expect(summary.totals.toolCalls).toBe(2);
    expect(summary.totals.toolLeafCalls).toBe(1); // codemode wrapper excluded

    const modelsRes = await SELF.fetch("https://example.com/api/stats/models?range=today");
    const modelsBody = (await modelsRes.json()) as any;
    expect(modelsBody.models.length).toBe(1);
    expect(modelsBody.models[0].modelId).toBe("claude-sonnet-4-5");
    expect(modelsBody.models[0].calls).toBe(2);
    expect(modelsBody.models[0].thinkingBreakdown.length).toBe(2);

    const sessionsRes = await SELF.fetch("https://example.com/api/stats/sessions?range=today");
    const sessionsBody = (await sessionsRes.json()) as any;
    expect(sessionsBody.sessions[0].sessionName).toBe("Initial build");
    expect(sessionsBody.sessions[0].endedAtMs).toBe(now);
  });
});
