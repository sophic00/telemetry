import type { TelemetryConfig } from "./config.ts";
import type { TelemetryDb } from "./db.ts";

export interface SyncResult {
  status: "synced" | "up_to_date" | "not_configured" | "error";
  batches: number;
  rowsSent: number;
  error?: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class TelemetrySyncer {
  private readonly getDb: () => TelemetryDb | null;
  private readonly getConfig: () => TelemetryConfig;
  private readonly fetchImpl: FetchLike;
  private activePromise: Promise<SyncResult> | null = null;

  constructor(
    getDb: () => TelemetryDb | null,
    getConfig: () => TelemetryConfig,
    fetchImpl: FetchLike = globalThis.fetch,
  ) {
    this.getDb = getDb;
    this.getConfig = getConfig;
    this.fetchImpl = fetchImpl;
  }

  async syncNow(maxBatches = 10): Promise<SyncResult> {
    if (this.activePromise) {
      return this.activePromise;
    }

    const cfg = this.getConfig();
    if (!cfg.syncEnabled || !cfg.syncUrl || !cfg.syncToken) {
      return { status: "not_configured", batches: 0, rowsSent: 0 };
    }

    const db = this.getDb();
    if (!db) {
      return { status: "up_to_date", batches: 0, rowsSent: 0 };
    }

    const run = async (): Promise<SyncResult> => {
      let batches = 0;
      let rowsSent = 0;
      const endpoint = `${cfg.syncUrl.replace(/\/+$/, "")}/api/ingest`;

      try {
        for (let i = 0; i < maxBatches; i++) {
          const batch = db.getPendingSyncBatch(cfg.syncBatchSize);
          if (batch.totalRows === 0) {
            return {
              status: batches > 0 ? "synced" : "up_to_date",
              batches,
              rowsSent,
            };
          }

          const res = await this.fetchImpl(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${cfg.syncToken}`,
            },
            body: JSON.stringify(batch.payload),
            signal: AbortSignal.timeout(cfg.syncTimeoutMs),
          });

          if (!res.ok) {
            const text = await res.text().catch(() => "");
            const msg = `HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ""}`;
            db.recordSyncError(msg);
            return { status: "error", batches, rowsSent, error: msg };
          }

          const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
          if (!body || body.ok !== true) {
            const msg = "Invalid ingest response payload";
            db.recordSyncError(msg);
            return { status: "error", batches, rowsSent, error: msg };
          }

          db.advanceSyncCursors(batch.cursors, Date.now());
          batches += 1;
          rowsSent += batch.totalRows;
        }

        return { status: "synced", batches, rowsSent };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        try {
          db.recordSyncError(msg);
        } catch {
          // Ignore DB errors if DB already closed during shutdown.
        }
        return { status: "error", batches, rowsSent, error: msg };
      } finally {
        this.activePromise = null;
      }
    };

    this.activePromise = run();
    return this.activePromise;
  }
}
