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

describe("Telemetry Worker & D1", () => {
  beforeAll(async () => {
    const migrations = Reflect.get(env, "TEST_MIGRATIONS") as Array<{ name: string; queries: string[] }>;
    await applyD1Migrations(env.DB, migrations);
  });

  it("serves /api/health", async () => {
    const res = await SELF.fetch("https://example.com/api/health");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, service: "telemetry" });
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
    expect(sessionsBody.sessions[0].agent).toBe("pi");

    // Ingest sessions from claude-code, antigravity, and opencode (and verify backward compat without `agent`).
    const multiAgentRes = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        projects: [
          {
            id: "proj-beta",
            machine_id: "m1",
            name: "beta",
            root_path: "/home/u/work/beta",
            repo_remote: null,
            created_at_ms: now - 10_000,
            updated_at_ms: now - 1_000,
          },
        ],
        sessions: [
          {
            id: "cc:s1",
            machine_id: "m1",
            project_id: "proj-beta",
            agent: "claude-code",
            mode: "cli",
            git_branch: "main",
            session_name: "CC work",
            is_subagent: 0,
            parent_session_id: null,
            is_ephemeral: 0,
            started_at_ms: now - 8_000,
            ended_at_ms: now - 1_000,
            updated_at_ms: now - 1_000,
          },
          {
            id: "ag:s1",
            machine_id: "m1",
            project_id: "proj-alpha",
            agent: "antigravity",
            mode: "antigravity",
            git_branch: "main",
            session_name: "AG work",
            is_subagent: 0,
            parent_session_id: null,
            is_ephemeral: 0,
            started_at_ms: now - 7_000,
            ended_at_ms: now - 1_000,
            updated_at_ms: now - 1_000,
          },
          {
            id: "oc:s1",
            machine_id: "m1",
            project_id: "proj-alpha",
            agent: "opencode",
            mode: "build",
            git_branch: "main",
            session_name: "OC work",
            is_subagent: 0,
            parent_session_id: null,
            is_ephemeral: 0,
            started_at_ms: now - 6_000,
            ended_at_ms: now - 1_000,
            updated_at_ms: now - 1_000,
          },
        ],
        prompts: [
          {
            id: "cc:p1",
            machine_id: "m1",
            session_id: "cc:s1",
            local_date: today,
            source: "claude",
            delivery_mode: "normal",
            char_count: 20,
            image_count: 0,
            created_at_ms: now - 7_000,
          },
        ],
        llm_calls: [
          {
            id: "cc:l1",
            machine_id: "m1",
            session_id: "cc:s1",
            local_date: today,
            source: "assistant",
            provider: "anthropic",
            model_id: "claude-opus-5-5",
            thinking_level: "high",
            stop_reason: "end_turn",
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 100,
            total_tokens: 1500,
            cost_total: 0.12,
            cost_from_provider: 1,
            deduped: 0,
            created_at_ms: now - 6_000,
          },
        ],
        tool_calls: [
          {
            id: "cc:s1:t1",
            machine_id: "m1",
            session_id: "cc:s1",
            local_date: today,
            tool_call_id: "t1",
            parent_tool_call_id: null,
            tool_name: "Bash",
            duration_ms: 120,
            is_error: 0,
            blocked: 0,
            created_at_ms: now - 5_500,
          },
        ],
      }),
    });
    expect(multiAgentRes.status).toBe(200);

    const agentsRes = await SELF.fetch("https://example.com/api/stats/agents?range=today");
    expect(agentsRes.status).toBe(200);
    const agentsBody = (await agentsRes.json()) as any;
    expect(agentsBody.agents.map((a: any) => a.agent).sort()).toEqual([
      "antigravity",
      "claude-code",
      "opencode",
      "pi",
    ]);

    const ccSummary = (await (
      await SELF.fetch("https://example.com/api/stats/summary?range=today&agent=claude-code")
    ).json()) as any;
    expect(ccSummary.availableAgents.sort()).toEqual(["antigravity", "claude-code", "opencode", "pi"]);
    expect(ccSummary.totals.prompts).toBe(1);
    expect(ccSummary.totals.totalTokens).toBe(1500);
    expect(ccSummary.totals.toolCalls).toBe(1);

    const ccProjects = (await (
      await SELF.fetch("https://example.com/api/stats/projects?range=today&agent=claude-code")
    ).json()) as any;
    expect(ccProjects.projects.map((p: any) => p.name)).toEqual(["beta"]);

    const ccModels = (await (
      await SELF.fetch("https://example.com/api/stats/models?range=today&agent=claude-code")
    ).json()) as any;
    expect(ccModels.models.map((m: any) => m.modelId)).toEqual(["claude-opus-5-5"]);

    const ccTools = (await (
      await SELF.fetch("https://example.com/api/stats/tools?range=today&agent=claude-code")
    ).json()) as any;
    expect(ccTools.rows.map((r: any) => r.toolName)).toEqual(["Bash"]);

    const ccSessions = (await (
      await SELF.fetch("https://example.com/api/stats/sessions?range=today&agent=claude-code")
    ).json()) as any;
    expect(ccSessions.sessions.length).toBe(1);
    expect(ccSessions.sessions[0].id).toBe("cc:s1");

    // Re-ingesting an llm_call with cost_total = 0 updates it when incoming cost_total > 0,
    // without overwriting an already-priced row.
    const zeroCall = {
      id: "ag:l-zero",
      machine_id: "m1",
      session_id: "ag:s1",
      local_date: today,
      source: "assistant",
      provider: "google",
      model_id: "gemini-4-neon",
      input_tokens: 1000,
      output_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 1100,
      cost_total: 0,
      cost_from_provider: 0,
      deduped: 0,
      created_at_ms: now - 5_000,
    };
    expect(
      (await SELF.fetch("https://example.com/api/ingest", { method: "POST", headers: AUTH_HEADERS, body: JSON.stringify({ llm_calls: [zeroCall] }) })).status,
    ).toBe(200);
    expect(
      (await SELF.fetch("https://example.com/api/ingest", {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ llm_calls: [{ ...zeroCall, cost_input: 0.003, cost_output: 0.0015, cost_total: 0.0045 }] }),
      })).status,
    ).toBe(200);
    expect(
      (await SELF.fetch("https://example.com/api/ingest", {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ llm_calls: [{ ...zeroCall, cost_total: 99.99, cost_from_provider: 1 }] }),
      })).status,
    ).toBe(200);

    const agSummary = (await (
      await SELF.fetch("https://example.com/api/stats/summary?range=today&agent=antigravity")
    ).json()) as any;
    expect(agSummary.totals.costTotal).toBeCloseTo(0.0045, 6);
  });
});
