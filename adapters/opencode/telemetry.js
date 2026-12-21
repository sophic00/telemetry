import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const CLI_BIN = join(homedir(), ".local", "bin", "agent-telemetry");
const DEBOUNCE_MS = 10_000;
let lastTriggerMs = 0;

function triggerImportAndSync() {
  const now = Date.now();
  if (now - lastTriggerMs < DEBOUNCE_MS) return;
  lastTriggerMs = now;
  try {
    const child = spawn(CLI_BIN, ["import", "opencode", "--sync", "--background"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    // Telemetry must never disrupt OpenCode.
  }
}

export default {
  id: "agent-telemetry",
  setup() {
    return {
      event: async ({ event }) => {
        if (!event || typeof event !== "object") return;
        const type = event.type;
        if (type === "session.idle") {
          triggerImportAndSync();
          return;
        }
        if (type === "session.status" && event.properties?.status?.type === "idle") {
          triggerImportAndSync();
        }
      },
    };
  },
};
