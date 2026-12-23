import { applyD1Migrations, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const AUTH_HEADERS = {
  Authorization: "Bearer test-ingest-token",
  "Content-Type": "application/json",
};

const DASH_HEADERS = {
  Authorization: "Bearer test-dashboard-token",
};

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

describe("Telemetry Worker & D1 (Rollups v2)", () => {
  beforeAll(async () => {
    const migrations = Reflect.get(env, "TEST_MIGRATIONS") as Array<{ name: string; queries: string[] }>;
    await applyD1Migrations(env.DB, migrations);
  });

  it("serves /api/health with security headers", async () => {
    const res = await SELF.fetch("https://example.com/api/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Vary")).toBe("Authorization");
    const body = await res.json();
    expect(body).toEqual({ ok: true, service: "telemetry" });
  });

  it("fails closed when DASHBOARD_TOKEN is unset and rejects unauthenticated stats reads", async () => {
    const { checkDashboardAccess } = await import("../src/auth.ts");
    const unconfigured = await checkDashboardAccess(
      new Request("https://example.com/api/stats/summary"),
      undefined,
    );
    expect(unconfigured?.status).toBe(503);
    expect(unconfigured?.headers.get("Cache-Control")).toBe("no-store");

    const unauth = await SELF.fetch("https://example.com/api/stats/summary");
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("Cache-Control")).toBe("no-store");
    expect(unauth.headers.get("Vary")).toBe("Authorization");
  });

  it("rejects multi-byte UTF-8 ingest bodies exceeding 2 MB with 413", async () => {
    const oversized = "é".repeat(1_200_000); // ~2.4 MB UTF-8, < 2M UTF-16 code units
    const res = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: oversized,
    });
    expect(res.status).toBe(413);
  });

  it("rejects unauthorized and non-v2 /api/ingest requests", async () => {
    const missing = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      body: JSON.stringify({ version: 2 }),
    });
    expect(missing.status).toBe(401);

    const wrong = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token", "Content-Type": "application/json" },
      body: JSON.stringify({ version: 2 }),
    });
    expect(wrong.status).toBe(401);

    const legacy = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ projects: [] }),
    });
    expect(legacy.status).toBe(400);
    const legacyBody = (await legacy.json()) as { ok: boolean; error: string };
    expect(legacyBody.ok).toBe(false);
    expect(legacyBody.error).toMatch(/version 2/i);
  });

  it("ingests rollups idempotently, respects monotonicity and clear_days, caches by data_version, and aggregates across machines", async () => {
    const today = todayUtc();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const now = Date.now();

    const batch1 = {
      version: 2,
      projects: [
        {
          id: "proj-alpha-m1",
          machine_id: "m1",
          name: "telemetry",
          root_path: "/home/u/work/telemetry",
          repo_remote: "https://github.com/u/telemetry",
          created_at_ms: now - 10_000,
          updated_at_ms: now - 5_000,
        },
        {
          id: "proj-alpha-m2",
          machine_id: "m2",
          name: "telemetry",
          root_path: "/Users/u/work/telemetry",
          repo_remote: "https://github.com/u/telemetry",
          created_at_ms: now - 10_000,
          updated_at_ms: now - 4_000,
        },
        {
          id: "proj-beta-m1",
          machine_id: "m1",
          name: "beta",
          root_path: "/home/u/work/beta",
          repo_remote: null,
          created_at_ms: now - 10_000,
          updated_at_ms: now - 3_000,
        },
      ],
      sessions: [
        {
          id: "sess-pi-1",
          machine_id: "m1",
          project_id: "proj-alpha-m1",
          agent: "pi",
          mode: "tui",
          git_branch: "main",
          session_name: "Initial build",
          is_subagent: 0,
          parent_session_id: null,
          is_ephemeral: 0,
          started_at_ms: now - 10_000,
          ended_at_ms: null,
          updated_at_ms: now - 5_000,
          prompts_count: 1,
          llm_calls_count: 2,
          total_tokens: 720,
          cost_total: 0.0064,
          active_ms: 6_000,
          first_local_date: today,
          last_local_date: today,
        },
        {
          id: "cc:s1",
          machine_id: "m1",
          project_id: "proj-beta-m1",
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
          prompts_count: 2,
          llm_calls_count: 1,
          total_tokens: 1_500,
          cost_total: 0.12,
          active_ms: 4_000,
          first_local_date: today,
          last_local_date: today,
        },
        {
          id: "ag:s1",
          machine_id: "m2",
          project_id: "proj-alpha-m2",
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
          prompts_count: 1,
          llm_calls_count: 1,
          total_tokens: 1_100,
          cost_total: 0.0045,
          active_ms: 2_000,
          first_local_date: today,
          last_local_date: today,
        },
        {
          id: "oc:s1",
          machine_id: "m1",
          project_id: "proj-alpha-m1",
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
          prompts_count: 0,
          llm_calls_count: 0,
          total_tokens: 0,
          cost_total: 0,
          active_ms: 0,
          first_local_date: null,
          last_local_date: null,
        },
      ],
      session_days: [
        { local_date: today, machine_id: "m1", session_id: "sess-pi-1", project_id: "proj-alpha-m1", agent: "pi", has_prompts: 1 },
        { local_date: today, machine_id: "m1", session_id: "cc:s1", project_id: "proj-beta-m1", agent: "claude-code", has_prompts: 1 },
        { local_date: today, machine_id: "m2", session_id: "ag:s1", project_id: "proj-alpha-m2", agent: "antigravity", has_prompts: 1 },
        { local_date: yesterday, machine_id: "m1", session_id: "sess-pi-1", project_id: "proj-alpha-m1", agent: "pi", has_prompts: 1 },
      ],
      daily_stats: [
        {
          local_date: today,
          machine_id: "m1",
          project_id: "proj-alpha-m1",
          agent: "pi",
          prompts: 1,
          llm_calls: 2,
          input_tokens: 300,
          output_tokens: 100,
          cache_read_tokens: 300,
          cache_write_tokens: 20,
          reasoning_tokens: 35,
          total_tokens: 720,
          cost_total: 0.0064,
          active_ms: 6_000,
          ui_wait_ms: 2_000,
          tool_calls: 2,
          tool_leaf_calls: 1,
          tool_errors: 0,
          last_event_ms: now - 4_000,
          updated_at_ms: now - 4_000,
        },
        {
          local_date: today,
          machine_id: "m1",
          project_id: "proj-beta-m1",
          agent: "claude-code",
          prompts: 2,
          llm_calls: 1,
          input_tokens: 1_000,
          output_tokens: 500,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 100,
          total_tokens: 1_500,
          cost_total: 0.12,
          active_ms: 4_000,
          ui_wait_ms: 0,
          tool_calls: 1,
          tool_leaf_calls: 1,
          tool_errors: 1,
          last_event_ms: now - 2_000,
          updated_at_ms: now - 2_000,
        },
        {
          local_date: today,
          machine_id: "m2",
          project_id: "proj-alpha-m2",
          agent: "antigravity",
          prompts: 1,
          llm_calls: 1,
          input_tokens: 1_000,
          output_tokens: 100,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 1_100,
          cost_total: 0.0045,
          active_ms: 2_000,
          ui_wait_ms: 0,
          tool_calls: 2,
          tool_leaf_calls: 2,
          tool_errors: 0,
          last_event_ms: now - 1_000,
          updated_at_ms: now - 1_000,
        },
        {
          local_date: yesterday,
          machine_id: "m1",
          project_id: "proj-alpha-m1",
          agent: "pi",
          prompts: 9,
          llm_calls: 9,
          input_tokens: 900,
          output_tokens: 90,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 990,
          cost_total: 0.99,
          active_ms: 9_000,
          ui_wait_ms: 0,
          tool_calls: 9,
          tool_leaf_calls: 9,
          tool_errors: 0,
          last_event_ms: now - 86_400_000,
          updated_at_ms: now - 86_400_000,
        },
      ],
      daily_model_stats: [
        {
          local_date: today,
          machine_id: "m1",
          project_id: "proj-alpha-m1",
          agent: "pi",
          provider: "anthropic",
          model_id: "claude-sonnet-4-5",
          thinking_level: "high",
          calls: 1,
          input_tokens: 100,
          output_tokens: 60,
          cache_read_tokens: 300,
          cache_write_tokens: 20,
          reasoning_tokens: 25,
          total_tokens: 480,
          cost_total: 0.0034,
          updated_at_ms: now - 4_000,
        },
        {
          local_date: today,
          machine_id: "m1",
          project_id: "proj-alpha-m1",
          agent: "pi",
          provider: "anthropic",
          model_id: "claude-sonnet-4-5",
          thinking_level: "low",
          calls: 1,
          input_tokens: 200,
          output_tokens: 40,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 10,
          total_tokens: 240,
          cost_total: 0.003,
          updated_at_ms: now - 4_000,
        },
        {
          local_date: today,
          machine_id: "m1",
          project_id: "proj-beta-m1",
          agent: "claude-code",
          provider: "anthropic",
          model_id: "claude-opus-5-5",
          thinking_level: "high",
          calls: 1,
          input_tokens: 1_000,
          output_tokens: 500,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 100,
          total_tokens: 1_500,
          cost_total: 0.12,
          updated_at_ms: now - 2_000,
        },
      ],
      daily_tool_stats: [
        {
          local_date: today,
          machine_id: "m1",
          project_id: "proj-alpha-m1",
          agent: "pi",
          tool_name: "read",
          total_calls: 1,
          leaf_calls: 1,
          nested_calls: 1,
          errors: 0,
          blocked: 0,
          duration_ms_sum: 20,
          duration_count: 1,
          updated_at_ms: now - 4_000,
        },
        {
          local_date: today,
          machine_id: "m2",
          project_id: "proj-alpha-m2",
          agent: "antigravity",
          tool_name: "read",
          total_calls: 2,
          leaf_calls: 2,
          nested_calls: 0,
          errors: 0,
          blocked: 0,
          duration_ms_sum: 200,
          duration_count: 2,
          updated_at_ms: now - 1_000,
        },
        {
          local_date: today,
          machine_id: "m1",
          project_id: "proj-beta-m1",
          agent: "claude-code",
          tool_name: "Bash",
          total_calls: 1,
          leaf_calls: 1,
          nested_calls: 0,
          errors: 1,
          blocked: 0,
          duration_ms_sum: 120,
          duration_count: 1,
          updated_at_ms: now - 2_000,
        },
      ],
    };

    const res1 = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(batch1),
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toMatchObject({ ok: true, version: 2 });

    const verAfterFirst = (
      await env.DB.prepare("SELECT value_int FROM sync_meta WHERE key = 'data_version'").first<{
        value_int: number;
      }>()
    )!.value_int;

    // Identical replay must leave data_version untouched (0 rows changed).
    const replayRes = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(batch1),
    });
    expect(replayRes.status).toBe(200);
    const verAfterReplay = (
      await env.DB.prepare("SELECT value_int FROM sync_meta WHERE key = 'data_version'").first<{
        value_int: number;
      }>()
    )!.value_int;
    expect(verAfterReplay).toBe(verAfterFirst);

    // First dashboard request is MISS; second is HIT with identical data.
    const dashRes1 = await SELF.fetch(`https://example.com/api/stats/dashboard?range=today&endDate=${today}`, {
      headers: DASH_HEADERS,
    });
    expect(dashRes1.status).toBe(200);
    expect(dashRes1.headers.get("X-Cache")).toBe("MISS");
    const dash1 = (await dashRes1.json()) as any;

    expect(dash1.summary.totals.prompts).toBe(4);
    expect(dash1.summary.totals.sessions).toBe(3);
    expect(dash1.summary.totals.totalTokens).toBe(3_320);
    expect(dash1.summary.totals.activeMs).toBe(12_000);
    expect(dash1.summary.totals.toolCalls).toBe(5);
    expect(dash1.summary.totals.toolLeafCalls).toBe(4);
    expect(dash1.summary.totals.toolErrors).toBe(1);
    expect(dash1.summary.availableAgents.sort()).toEqual(["antigravity", "claude-code", "opencode", "pi"]);
    expect(dash1.summary.availableProjects.sort()).toEqual(["beta", "telemetry"]);

    // The chart's per-agent split must add up to the headline totals.
    const daily = dash1.dailyByAgent as Array<Record<string, number | string>>;
    expect(new Set(daily.map((d) => d.localDate))).toEqual(new Set([today]));
    for (const key of ["prompts", "totalTokens", "costTotal", "activeMs", "toolLeafCalls"]) {
      expect(daily.reduce((acc, d) => acc + Number(d[key]), 0)).toBeCloseTo(dash1.summary.totals[key], 6);
    }

    const telemetryProj = dash1.projects.find((p: any) => p.name === "telemetry");
    expect(telemetryProj.machineCount).toBe(2);
    expect(telemetryProj.sessions).toBe(3);

    // Weighted average duration for `read`: (20 + 200) / (1 + 2) = 73.333...
    const readTool = dash1.tools.rows.find((r: any) => r.toolName === "read");
    expect(readTool.totalCalls).toBe(3);
    expect(readTool.avgDurationMs).toBeCloseTo(220 / 3, 6);

    const sonnet = dash1.models.find((m: any) => m.modelId === "claude-sonnet-4-5");
    expect(sonnet.calls).toBe(2);
    expect(sonnet.thinkingBreakdown.length).toBe(2);

    const dashRes2 = await SELF.fetch(`https://example.com/api/stats/dashboard?range=today&endDate=${today}`, {
      headers: DASH_HEADERS,
    });
    expect(dashRes2.status).toBe(200);
    expect(dashRes2.headers.get("X-Cache")).toBe("HIT");
    expect(await dashRes2.json()).toEqual(dash1);

    // Update session (monotonic ended_at_ms) + reject stale session replay + clear_days wipes yesterday.
    const updateRes = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        version: 2,
        sessions: [
          {
            ...batch1.sessions[0],
            ended_at_ms: now,
            updated_at_ms: now,
          },
        ],
        clear_days: [{ machine_id: "m1", local_date: yesterday }],
      }),
    });
    expect(updateRes.status).toBe(200);

    const verAfterUpdate = (
      await env.DB.prepare("SELECT value_int FROM sync_meta WHERE key = 'data_version'").first<{
        value_int: number;
      }>()
    )!.value_int;
    expect(verAfterUpdate).toBe(verAfterFirst + 1);

    // Stale replay must NOT overwrite session_name or ended_at_ms.
    const staleRes = await SELF.fetch("https://example.com/api/ingest", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        version: 2,
        sessions: [
          {
            ...batch1.sessions[0],
            session_name: "Stale Name",
            ended_at_ms: null,
            updated_at_ms: now - 9_000,
          },
        ],
      }),
    });
    expect(staleRes.status).toBe(200);

    // Cache must now MISS due to bumped data_version, and yesterday's cleared rows must be gone.
    const allRes = await SELF.fetch(`https://example.com/api/stats/dashboard?range=all`, {
      headers: DASH_HEADERS,
    });
    expect(allRes.headers.get("X-Cache")).toBe("MISS");
    const allBody = (await allRes.json()) as any;
    expect(allBody.summary.totals.prompts).toBe(4);

    // Verify all individual /api/stats/* endpoints agree and respect filters.
    const ccSummary = (await (
      await SELF.fetch(`https://example.com/api/stats/summary?range=today&endDate=${today}&agent=claude-code`, {
        headers: DASH_HEADERS,
      })
    ).json()) as any;
    expect(ccSummary.totals.prompts).toBe(2);
    expect(ccSummary.totals.totalTokens).toBe(1_500);

    const ccAgents = (await (
      await SELF.fetch(`https://example.com/api/stats/agents?range=today&endDate=${today}&agent=claude-code`, {
        headers: DASH_HEADERS,
      })
    ).json()) as any;
    expect(ccAgents.agents.map((a: any) => a.agent)).toEqual(["claude-code"]);

    const ccProjects = (await (
      await SELF.fetch(`https://example.com/api/stats/projects?range=today&endDate=${today}&agent=claude-code`, {
        headers: DASH_HEADERS,
      })
    ).json()) as any;
    expect(ccProjects.projects.map((p: any) => p.name)).toEqual(["beta"]);

    const ccModels = (await (
      await SELF.fetch(`https://example.com/api/stats/models?range=today&endDate=${today}&agent=claude-code`, {
        headers: DASH_HEADERS,
      })
    ).json()) as any;
    expect(ccModels.models.map((m: any) => m.modelId)).toEqual(["claude-opus-5-5"]);

    const ccTools = (await (
      await SELF.fetch(`https://example.com/api/stats/tools?range=today&endDate=${today}&agent=claude-code`, {
        headers: DASH_HEADERS,
      })
    ).json()) as any;
    expect(ccTools.rows.map((r: any) => r.toolName)).toEqual(["Bash"]);

    const sessionsBody = (await (
      await SELF.fetch(`https://example.com/api/stats/sessions?range=today&endDate=${today}&agent=pi`, {
        headers: DASH_HEADERS,
      })
    ).json()) as any;
    expect(sessionsBody.sessions.length).toBe(1);
    expect(sessionsBody.sessions[0].sessionName).toBe("Initial build");
    expect(sessionsBody.sessions[0].endedAtMs).toBe(now);
    expect(sessionsBody.sessions[0].prompts).toBe(1);
    expect(sessionsBody.sessions[0].totalTokens).toBe(720);
  });
});
