import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../core/src/config.ts";
import { TelemetryDb } from "../../core/src/db.ts";
import { loadPricingCatalog } from "../../core/src/pricing.ts";
import {
  getAgentsBreakdown,
  getModelsBreakdown,
  getPeriodSummary,
  getProjectsBreakdown,
  getStatus,
  getToolsBreakdown,
} from "../../core/src/queries.ts";
import { TelemetrySyncer } from "../../core/src/sync.ts";
import { handleAntigravityHook, importAntigravitySessions } from "./antigravity.ts";
import { handleClaudeHook, importClaudeSessions } from "./claude.ts";
import { installAdapters } from "./install.ts";
import { importOpenCodeSessions } from "./opencode.ts";

const CLI_BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "agent-telemetry");

function readStdinJson(timeoutMs = 1_500): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise) => {
    if (process.stdin.isTTY) {
      resolvePromise({});
      return;
    }
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          resolvePromise(parsed as Record<string, unknown>);
          return;
        }
      } catch {
        // Ignore malformed hook stdin.
      }
      resolvePromise({});
    };

    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function spawnBackgroundSync(): void {
  try {
    const child = spawn(CLI_BIN_PATH, ["sync"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    // Never disrupt hook callers if background spawn fails.
  }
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
  return `${(ms / 3_600_000).toFixed(2)}h`;
}

async function runReprice(args: string[]): Promise<void> {
  const flags = new Set(args);
  const dryRun = flags.has("--dry-run");
  const shouldSync = flags.has("--sync");

  const cfg = loadConfig();
  const pricing = loadPricingCatalog(cfg);
  const db = new TelemetryDb(cfg.dbPath);
  try {
    const res = db.repriceZeroCostLlmCalls(
      (provider, modelId, tokens) => pricing.estimate(provider, modelId, tokens),
      { dryRun },
    );

    const report: Record<string, unknown> = {
      dryRun,
      dbPath: cfg.dbPath,
      scanned: res.scanned,
      updated: res.updated,
      totalAddedUsd: Number(res.totalAddedUsd.toFixed(6)),
    };

    if (!dryRun && res.updatedRows.length > 0) {
      const minCreated = res.updatedRows.reduce(
        (min, r) => (r.created_at_ms < min ? r.created_at_ms : min),
        res.updatedRows[0].created_at_ms,
      );

      if (shouldSync && cfg.syncEnabled && cfg.syncUrl && cfg.syncToken) {
        const endpoint = `${cfg.syncUrl.replace(/\/+$/, "")}/api/ingest`;
        const chunkSize = 500;
        let batches = 0;
        let rowsSent = 0;
        let syncErr: string | null = null;

        try {
          for (let i = 0; i < res.updatedRows.length; i += chunkSize) {
            const chunk = res.updatedRows.slice(i, i + chunkSize);
            const resp = await fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${cfg.syncToken}`,
              },
              body: JSON.stringify({ llm_calls: chunk }),
              signal: AbortSignal.timeout(20_000),
            });
            if (!resp.ok) {
              const text = await resp.text().catch(() => "");
              syncErr = `HTTP ${resp.status}${text ? `: ${text.slice(0, 160)}` : ""}`;
              break;
            }
            const body = (await resp.json().catch(() => null)) as { ok?: boolean } | null;
            if (!body || body.ok !== true) {
              syncErr = "Invalid ingest response payload";
              break;
            }
            batches += 1;
            rowsSent += chunk.length;
          }
        } catch (err) {
          syncErr = err instanceof Error ? err.message : String(err);
        }

        if (syncErr) {
          db.rewindSyncCursor("llm_calls", minCreated);
          report.sync = { status: "error", batches, rowsSent, error: syncErr };
          process.exitCode = 1;
        } else {
          report.sync = { status: "synced", batches, rowsSent };
        }
      } else {
        db.rewindSyncCursor("llm_calls", minCreated);
        if (shouldSync) {
          report.sync = { status: "not_configured" };
        }
      }
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    db.close();
  }
}

async function runSync(args: string[]): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.enabled) {
    console.log(JSON.stringify({ status: "disabled" }));
    return;
  }

  let maxBatches = 500;
  let resyncSessions = false;
  let resyncAll = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--resync-sessions") resyncSessions = true;
    else if (a === "--resync-all") resyncAll = true;
    else if (a === "--max-batches" && args[i + 1]) maxBatches = Math.max(1, Number(args[++i]) || 500);
  }

  const syncCfg = { ...cfg, syncTimeoutMs: Math.max(cfg.syncTimeoutMs, 20_000) };
  const db = new TelemetryDb(cfg.dbPath);
  try {
    if (resyncAll) {
      db.resetAllSyncCursors();
    } else if (resyncSessions) {
      db.resetTableSyncCursor("sessions");
    }
    const syncer = new TelemetrySyncer(
      () => db,
      () => syncCfg,
    );
    const result = await syncer.syncNow(maxBatches);
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "error") {
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

async function runImport(args: string[]): Promise<void> {
  const target = (args[0] || "all").toLowerCase();
  const flags = new Set(args.slice(1));
  const dryRun = flags.has("--dry-run");
  const force = flags.has("--force");
  const shouldSync = flags.has("--sync");

  const cfg = loadConfig();
  const db = dryRun || !cfg.enabled ? null : new TelemetryDb(cfg.dbPath);
  const report: Record<string, unknown> = {
    dryRun,
    dbPath: cfg.dbPath,
    enabled: cfg.enabled,
  };

  try {
    if (target === "claude" || target === "claude-code" || target === "all") {
      report.claude = await importClaudeSessions(db, cfg, { dryRun, force });
    }
    if (target === "antigravity" || target === "all") {
      report.antigravity = await importAntigravitySessions(db, cfg, { dryRun, force });
    }
    if (target === "opencode" || target === "all") {
      report.opencode = await importOpenCodeSessions(db, cfg, { dryRun, full: force });
    }
    if (!report.claude && !report.antigravity && !report.opencode) {
      throw new Error(`Unknown import target: ${target}. Use claude | antigravity | opencode | all.`);
    }

    if (shouldSync && db && cfg.syncEnabled && cfg.syncUrl && cfg.syncToken) {
      const syncer = new TelemetrySyncer(
        () => db,
        () => cfg,
      );
      report.sync = await syncer.syncNow(200);
    }
  } finally {
    db?.close();
  }

  console.log(JSON.stringify(report, null, 2));
}

function runStats(sub: string): void {
  const cfg = loadConfig();
  const db = new TelemetryDb(cfg.dbPath);
  try {
    switch (sub) {
      case "today":
      case "week":
      case "month": {
        const s = getPeriodSummary(db, sub);
        const cacheDenom = s.inputTokens + s.cacheReadTokens;
        const cachePct = cacheDenom > 0 ? `${((s.cacheReadTokens / cacheDenom) * 100).toFixed(1)}%` : "0.0%";
        console.log(`Agent Telemetry · ${s.label}`);
        console.log(`  Prompts: ${s.prompts} (${s.sessions} sessions)`);
        console.log(`  Tokens : ${fmtTokens(s.totalTokens)} total (in ${fmtTokens(s.inputTokens)} · out ${fmtTokens(s.outputTokens)} · cache ${fmtTokens(s.cacheReadTokens)}, ${cachePct} hit)`);
        console.log(`  Cost   : ${fmtCost(s.costTotal)} (${s.llmCalls} LLM calls)`);
        console.log(`  Hours  : ${fmtHours(s.activeMs)} active (${fmtHours(s.uiWaitMs)} UI wait excluded)`);
        console.log(`  Tools  : ${s.toolLeafCalls} leaf / ${s.toolCalls} total`);
        return;
      }
      case "agents":
        console.table(
          getAgentsBreakdown(db).map((r) => ({
            agent: r.agent,
            sessions: r.sessions,
            prompts: r.prompts,
            tokens: fmtTokens(r.totalTokens),
            tools: r.toolCalls,
            hours: fmtHours(r.activeMs),
            cost: fmtCost(r.costTotal),
          })),
        );
        return;
      case "projects":
        console.table(
          getProjectsBreakdown(db).slice(0, 20).map((r) => ({
            project: r.name,
            sessions: r.sessions,
            prompts: r.prompts,
            tokens: fmtTokens(r.totalTokens),
            hours: fmtHours(r.activeMs),
            cost: fmtCost(r.costTotal),
          })),
        );
        return;
      case "models":
        console.table(
          getModelsBreakdown(db).slice(0, 20).map((r) => ({
            model: `${r.provider}/${r.modelId}`,
            levels: r.thinkingLevels,
            calls: r.calls,
            tokens: fmtTokens(r.totalTokens),
            cost: fmtCost(r.costTotal),
          })),
        );
        return;
      case "tools":
        console.table(
          getToolsBreakdown(db).rows.slice(0, 20).map((r) => ({
            tool: r.toolName,
            leaf: r.leafCalls,
            nested: r.nestedCalls,
            errors: r.errors,
            blocked: r.blocked,
          })),
        );
        return;
      case "status":
        console.log(JSON.stringify(getStatus(db, cfg), null, 2));
        return;
      default:
        throw new Error(`Unknown stats subcommand: ${sub}`);
    }
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (cmd === "hook") {
    const agent = argv[1];
    const eventName = argv[2] || "";
    const payload = await readStdinJson();
    const cfg = loadConfig();

    if (agent === "antigravity") {
      const defaultOut = eventName === "PreToolUse" || eventName === "Stop" ? { decision: "allow" } : {};
      if (!cfg.enabled) {
        process.stdout.write(`${JSON.stringify(defaultOut)}\n`);
        return;
      }
      const db = new TelemetryDb(cfg.dbPath);
      try {
        const res = await handleAntigravityHook(eventName, payload, db, cfg);
        process.stdout.write(`${JSON.stringify(res.stdout)}\n`);
        if (res.shouldBackgroundSync && cfg.syncEnabled && cfg.syncUrl && cfg.syncToken) {
          spawnBackgroundSync();
        }
      } catch {
        process.stdout.write(`${JSON.stringify(defaultOut)}\n`);
      } finally {
        db.close();
      }
      return;
    }

    if (agent === "claude" || agent === "claude-code") {
      if (!cfg.enabled) {
        process.stdout.write("{}\n");
        return;
      }
      const db = new TelemetryDb(cfg.dbPath);
      try {
        const res = await handleClaudeHook(eventName, payload, db, cfg);
        process.stdout.write("{}\n");
        if (res.shouldBackgroundSync && cfg.syncEnabled && cfg.syncUrl && cfg.syncToken) {
          spawnBackgroundSync();
        }
      } catch {
        process.stdout.write("{}\n");
      } finally {
        db.close();
      }
      return;
    }

    process.stdout.write("{}\n");
    return;
  }

  if (cmd === "import") {
    await runImport(argv.slice(1));
    return;
  }

  if (cmd === "reprice") {
    await runReprice(argv.slice(1));
    return;
  }

  if (cmd === "sync") {
    await runSync(argv.slice(1));
    return;
  }

  if (cmd === "stats") {
    runStats((argv[1] || "today").toLowerCase());
    return;
  }

  if (cmd === "install") {
    const flags = new Set(argv.slice(1));
    const all = flags.has("--all") || flags.size === 0;
    const res = installAdapters({
      claude: all || flags.has("--claude"),
      antigravity: all || flags.has("--antigravity"),
      opencode: all || flags.has("--opencode"),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.log(
    [
      "Usage: agent-telemetry <command>",
      "  hook claude <Event>                               Handle Claude Code lifecycle hook (stdin JSON)",
      "  hook antigravity <Event>                          Handle Antigravity lifecycle hook (stdin JSON)",
      "  import <claude|antigravity|opencode|all> [flags]  Import transcripts/DB (--dry-run --force --sync)",
      "  reprice [--dry-run] [--sync]                      Backfill API-rate costs on $0 antigravity/claude rows",
      "  sync [--max-batches N] [--resync-sessions] [--resync-all] Sync pending rows to Cloudflare D1",
      "  stats [today|week|month|agents|projects|models|tools|status]",
      "  install [--claude|--antigravity|--opencode|--all] Wire local hooks/plugins idempotently",
    ].join("\n"),
  );
  if (cmd && cmd !== "--help" && cmd !== "-h") {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
