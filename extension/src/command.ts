import type { TelemetryCollector } from "./collector.ts";
import type { AutocompleteItem, ExtensionAPI } from "./pi-types.ts";
import {
  getAgentsBreakdown,
  getModelsBreakdown,
  getPeriodSummary,
  getProjectsBreakdown,
  getStatus,
  getToolsBreakdown,
} from "./queries.ts";

const SUBCOMMANDS: AutocompleteItem[] = [
  { value: "today", label: "today", description: "Today's prompts, tokens, cost, and agent hours" },
  { value: "week", label: "week", description: "Trailing 7 days summary" },
  { value: "month", label: "month", description: "Trailing 30 days summary" },
  { value: "agents", label: "agents", description: "Totals grouped by coding agent (Pi, Claude Code, Antigravity, OpenCode)" },
  { value: "projects", label: "projects", description: "Totals grouped by project" },
  { value: "models", label: "models", description: "Totals grouped by provider & model" },
  { value: "tools", label: "tools", description: "Tool usage, nested codemode calls, and errors" },
  { value: "status", label: "status", description: "Local SQLite & Cloudflare D1 sync status" },
  { value: "sync", label: "sync", description: "Push pending local telemetry rows to Cloudflare D1" },
];

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtCost(n: number): string {
  if (n >= 10) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(4)}`;
}

function fmtHours(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = ms / 3_600_000;
  return `${hrs.toFixed(2)}h`;
}

function padRow(cols: string[], widths: number[]): string {
  return cols
    .map((col, idx) => {
      const w = widths[idx] ?? col.length;
      return idx === 0 ? col.padEnd(w) : col.padStart(w);
    })
    .join("  ");
}

export function registerTelemetryCommand(pi: ExtensionAPI, collector: TelemetryCollector): void {
  pi.registerCommand("telemetry", {
    description: "Inspect local agent telemetry and sync to Cloudflare D1",
    getArgumentCompletions: (prefix) => {
      const clean = prefix.trim().toLowerCase();
      const matches = SUBCOMMANDS.filter((item) => item.label.startsWith(clean));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const sub = (args.trim().split(/\s+/)[0] || "today").toLowerCase();
      const cfg = collector.getConfig();
      if (!cfg.enabled) {
        ctx.ui.notify("Telemetry is disabled (AGENT_TELEMETRY_ENABLED / PI_TELEMETRY_ENABLED=false).", "warning");
        return;
      }

      const db = collector.ensureInitialized();
      if (!db) {
        ctx.ui.notify("Telemetry database is unavailable.", "error");
        return;
      }

      switch (sub) {
        case "today":
        case "week":
        case "month": {
          const s = getPeriodSummary(db, sub);
          const cacheDenom = s.inputTokens + s.cacheReadTokens;
          const cachePct = cacheDenom > 0 ? `${((s.cacheReadTokens / cacheDenom) * 100).toFixed(1)}%` : "0.0%";
          const errPct = s.toolCalls > 0 ? `${((s.toolErrors / s.toolCalls) * 100).toFixed(1)}%` : "0.0%";
          const lines = [
            `Agent Telemetry · ${s.label}`,
            `  Prompts: ${fmtInt(s.prompts)} (${fmtInt(s.sessions)} sessions)`,
            `  Tokens : ${fmtTokens(s.totalTokens)} total (in ${fmtTokens(s.inputTokens)} · out ${fmtTokens(s.outputTokens)} · cache ${fmtTokens(s.cacheReadTokens)}, ${cachePct} hit)`,
            `  Cost   : ${fmtCost(s.costTotal)} (${fmtInt(s.llmCalls)} LLM calls)`,
            `  Hours  : ${fmtHours(s.activeMs)} active (excluded ${fmtHours(s.uiWaitMs)} UI wait)`,
            `  Tools  : ${fmtInt(s.toolLeafCalls)} leaf / ${fmtInt(s.toolCalls)} total (${errPct} errors)`,
          ];
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }

        case "agents": {
          const rows = getAgentsBreakdown(db);
          if (rows.length === 0) {
            ctx.ui.notify("No agent telemetry recorded yet.", "info");
            return;
          }
          const tableRows = rows.map((r) => [
            r.agent.slice(0, 14),
            fmtInt(r.sessions),
            fmtInt(r.prompts),
            fmtTokens(r.totalTokens),
            fmtHours(r.activeMs),
            fmtCost(r.costTotal),
            fmtInt(r.toolCalls),
          ]);
          const widths = [14, 5, 7, 8, 7, 8, 6];
          const lines = [
            "Agent Telemetry · By Agent",
            padRow(["Agent", "Sess", "Prompts", "Tokens", "Hours", "Cost", "Tools"], widths),
            ...tableRows.map((r) => padRow(r, widths)),
          ];
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }

        case "projects": {
          const rows = getProjectsBreakdown(db);
          if (rows.length === 0) {
            ctx.ui.notify("No project telemetry recorded yet.", "info");
            return;
          }
          const tableRows = rows.slice(0, 15).map((r) => [
            r.name.slice(0, 26),
            fmtInt(r.sessions),
            fmtInt(r.prompts),
            fmtTokens(r.totalTokens),
            fmtHours(r.activeMs),
            fmtCost(r.costTotal),
          ]);
          const widths = [26, 5, 7, 8, 7, 8];
          const lines = [
            "Agent Telemetry · By Project",
            padRow(["Project", "Sess", "Prompts", "Tokens", "Hours", "Cost"], widths),
            ...tableRows.map((r) => padRow(r, widths)),
          ];
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }

        case "models": {
          const rows = getModelsBreakdown(db);
          if (rows.length === 0) {
            ctx.ui.notify("No model usage recorded yet.", "info");
            return;
          }
          const tableRows = rows.slice(0, 15).map((r) => [
            `${r.provider}/${r.modelId}`.slice(0, 32),
            fmtInt(r.calls),
            fmtTokens(r.totalTokens),
            fmtTokens(r.reasoningTokens),
            fmtCost(r.costTotal),
          ]);
          const widths = [32, 6, 8, 8, 8];
          const lines = [
            "Agent Telemetry · By Model (all thinking levels combined)",
            padRow(["Model", "Calls", "Tokens", "Reason", "Cost"], widths),
            ...tableRows.map((r) => padRow(r, widths)),
          ];
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }

        case "tools": {
          const { rows, totals } = getToolsBreakdown(db);
          if (rows.length === 0) {
            ctx.ui.notify("No tool calls recorded yet.", "info");
            return;
          }
          const tableRows = rows.slice(0, 15).map((r) => [
            r.toolName.slice(0, 24),
            fmtInt(r.leafCalls),
            fmtInt(r.nestedCalls),
            fmtInt(r.errors),
            fmtInt(r.blocked),
            r.avgDurationMs !== null ? `${Math.round(r.avgDurationMs)}ms` : "-",
          ]);
          const widths = [24, 6, 6, 5, 5, 8];
          const lines = [
            `Agent Telemetry · By Tool (leaf ${fmtInt(totals.leafCalls)} · total ${fmtInt(totals.totalCalls)} · nested ${fmtInt(totals.nestedCalls)})`,
            padRow(["Tool", "Leaf", "Nest", "Err", "Blk", "Avg"], widths),
            ...tableRows.map((r) => padRow(r, widths)),
          ];
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }

        case "status": {
          const st = getStatus(db, cfg);
          const syncDesc = st.sync.configured
            ? `enabled -> ${st.sync.url}`
            : "not configured (set syncUrl + syncToken in ~/.pi/agent/telemetry.json)";
          const lastSync = st.sync.lastSyncedAtMs
            ? new Date(st.sync.lastSyncedAtMs).toISOString()
            : "never";
          const lines = [
            "Agent Telemetry · Status",
            `  DB      : ${st.dbPath}`,
            `  Machine : ${st.machineId}`,
            `  Rows    : ${fmtInt(st.counts.projects)} projects · ${fmtInt(st.counts.sessions)} sessions · ${fmtInt(st.counts.prompts)} prompts · ${fmtInt(st.counts.llmCalls)} LLM calls · ${fmtInt(st.counts.toolCalls)} tools`,
            `  Runs    : ${fmtInt(st.counts.runs)} total (${fmtInt(st.counts.runningRuns)} running · ${fmtInt(st.counts.crashedRuns)} recovered)`,
            `  CF Sync : ${syncDesc}`,
            `  Pending : ${fmtInt(st.sync.pendingTotal)} dirty (${fmtInt(st.sync.pendingByTable.projects)} proj · ${fmtInt(st.sync.pendingByTable.sessions)} sess · ${fmtInt(st.sync.pendingByTable.days)} days) · last sync ${lastSync}`,
          ];
          if (st.sync.nextRetryAtMs > Date.now()) {
            lines.push(`  Backoff : next auto-retry ${new Date(st.sync.nextRetryAtMs).toISOString()} (${st.sync.consecutiveFailures} fail)`);
          }
          if (st.sync.lastError) {
            lines.push(`  Last Err: ${st.sync.lastError}`);
          }
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }

        case "sync": {
          const res = await collector.getSyncer().syncNow(25);
          if (res.status === "not_configured") {
            ctx.ui.notify(
              "Cloudflare sync not configured. Set syncUrl & syncToken in ~/.pi/agent/telemetry.json (or PI_TELEMETRY_SYNC_URL / PI_TELEMETRY_SYNC_TOKEN).",
              "warning",
            );
            return;
          }
          if (res.status === "error") {
            ctx.ui.notify(`Sync failed after ${res.rowsSent} rows: ${res.error ?? "unknown error"}`, "error");
            return;
          }
          if (res.status === "up_to_date") {
            ctx.ui.notify("Cloudflare D1 is already up to date.", "info");
            return;
          }
          ctx.ui.notify(`Synced ${fmtInt(res.rowsSent)} rollup row(s) in ${res.batches} batch(es) to Cloudflare D1.`, "info");
          return;
        }

        default:
          ctx.ui.notify(
            "Usage: /telemetry [today|week|month|agents|projects|models|tools|status|sync]",
            "warning",
          );
      }
    },
  });
}
