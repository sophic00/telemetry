import { describe, expect, it } from "vitest";
import { MAX_DAILY_COLUMNS, buildColumns, niceTicks } from "../public/series.js";

const row = (localDate, agent, costTotal) => ({ localDate, agent, costTotal });
const total = (columns) =>
  columns.reduce((acc, c) => acc + [...c.byAgent.values()].reduce((sum, v) => sum + v.costTotal, 0), 0);

describe("buildColumns", () => {
  it("keeps empty days so the time axis is evenly spaced", () => {
    const { unit, columns } = buildColumns([row("2026-02-27", "pi", 1), row("2026-03-02", "pi", 2)], null, null);
    expect(unit).toBe("day");
    expect(columns.map((c) => c.end)).toEqual(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
    expect(columns[1].byAgent.size).toBe(0);
  });

  it("covers the requested range even when activity does not", () => {
    const { columns } = buildColumns([row("2026-12-20", "pi", 1)], "2026-12-18", "2026-12-24");
    expect(columns.length).toBe(7);
    expect(columns[2].byAgent.get("pi").costTotal).toBe(1);
  });

  it("groups long ranges into weeks ending on the last day without losing any value", () => {
    const rows = Array.from({ length: MAX_DAILY_COLUMNS + 3 }, (_, i) =>
      row(new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10), i % 2 ? "pi" : "opencode", 1),
    );
    const { unit, columns } = buildColumns(rows, null, null);
    expect(unit).toBe("week");
    expect(columns[0].start).toBe(rows[0].localDate);
    expect(columns.at(-1).end).toBe(rows.at(-1).localDate);
    expect(total(columns)).toBe(rows.length);
  });

  it("returns nothing when there are no dates to plot", () => {
    expect(buildColumns([], null, null).columns).toEqual([]);
  });
});

describe("niceTicks", () => {
  it("uses round steps that reach the maximum", () => {
    expect(niceTicks(264.86)).toEqual([0, 100, 200, 300]);
    expect(niceTicks(100)).toEqual([0, 25, 50, 75, 100]);
    expect(niceTicks(0.3)).toEqual([0, 0.1, 0.2, 0.3]);
  });

  it("never splits whole-number metrics into fractions", () => {
    expect(niceTicks(2, { integer: true })).toEqual([0, 1, 2]);
  });
});
