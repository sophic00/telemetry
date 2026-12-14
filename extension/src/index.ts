import { TelemetryCollector } from "./collector.ts";
import { registerTelemetryCommand } from "./command.ts";
import type { ExtensionAPI } from "./pi-types.ts";

/**
 * Pi Telemetry Extension entry point.
 * Important: never open SQLite or start timers inside this factory (`pi --list-models` runs it).
 */
export function registerTelemetry(pi: ExtensionAPI): void {
  const collector = new TelemetryCollector();
  collector.attach(pi);
  registerTelemetryCommand(pi, collector);
}

export default registerTelemetry;
