import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_CLI_BIN = join(homedir(), ".local", "bin", "agent-telemetry");
const DEFAULT_COALESCE_MS = 1_000;
const DEFAULT_MIN_INTERVAL_MS = 10_000;

export const TRIGGER_EVENT_TYPES = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.ended",
  "session.step.failed",
  "session.compaction.ended",
  "session.compaction.failed",
];

export function createOpenCodeTelemetryPlugin({
  cliBin = DEFAULT_CLI_BIN,
  coalesceMs = DEFAULT_COALESCE_MS,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  spawnImpl = spawn,
} = {}) {
  return {
    id: "agent-telemetry",
    setup(ctx) {
      if (typeof ctx?.event?.subscribe !== "function") {
        return () => {};
      }

      const controller = new AbortController();
      let lastSpawnMs = 0;
      let timer = null;

      function scheduleImportAndSync() {
        if (controller.signal.aborted || timer !== null) return;
        const delay = Math.max(coalesceMs, lastSpawnMs + minIntervalMs - Date.now());
        timer = setTimeout(() => {
          timer = null;
          lastSpawnMs = Date.now();
          try {
            const child = spawnImpl(cliBin, ["import", "opencode", "--sync", "--background"], {
              detached: true,
              stdio: "ignore",
            });
            child.unref();
          } catch {
            // Telemetry must never disrupt OpenCode.
          }
        }, delay);
        timer.unref?.();
      }

      (async () => {
        try {
          const stream = ctx.event.subscribe({
            types: TRIGGER_EVENT_TYPES,
            signal: controller.signal,
          });
          for await (const _ of stream) {
            if (controller.signal.aborted) break;
            scheduleImportAndSync();
          }
        } catch {
          // Telemetry must never disrupt OpenCode (including AbortError on dispose).
        }
      })();

      return () => {
        clearTimeout(timer);
        timer = null;
        controller.abort();
      };
    },
  };
}

export default createOpenCodeTelemetryPlugin();
