import { describe, expect, it } from "vitest";
import { fmtCost, fmtDay, fmtDuration, fmtHours, fmtTokens } from "../public/format.js";

describe("fmtTokens (browser)", () => {
  it("formats basic values across raw, k, and M ranges", () => {
    expect(fmtTokens(0)).toBe("0");
    expect(fmtTokens(42)).toBe("42");
    expect(fmtTokens(999)).toBe("999");
    expect(fmtTokens(1_000)).toBe("1k");
    expect(fmtTokens(1_500)).toBe("1.5k");
    expect(fmtTokens(1_000_000)).toBe("1M");
    expect(fmtTokens(8_850_000)).toBe("8.85M");
    expect(fmtTokens(523_300_000)).toBe("523.3M");
  });

  it("formats billions including screenshot totals", () => {
    expect(fmtTokens(1_000_000_000)).toBe("1B");
    expect(fmtTokens(1_800_000_000)).toBe("1.8B");
    expect(fmtTokens(2_168_080_000)).toBe("2.17B");
    expect(fmtTokens(3_928_020_000)).toBe("3.93B");
    expect(fmtTokens(7_057_730_000)).toBe("7.06B");
  });

  it("formats higher short-scale denominations", () => {
    expect(fmtTokens(1e12)).toBe("1T");
    expect(fmtTokens(1.8e12)).toBe("1.8T");
    expect(fmtTokens(1e15)).toBe("1Q");
    expect(fmtTokens(2.5e15)).toBe("2.5Q");
    expect(fmtTokens(1e18)).toBe("1Qi");
    expect(fmtTokens(1e21)).toBe("1Sx");
    expect(fmtTokens(1e24)).toBe("1Sp");
    expect(fmtTokens(1e27)).toBe("1Oc");
  });

  it("rolls over units on rounding boundaries", () => {
    expect(fmtTokens(999.5)).toBe("1k");
    expect(fmtTokens(999_949)).toBe("999.9k");
    expect(fmtTokens(999_950)).toBe("1M");
    expect(fmtTokens(999_994_999)).toBe("999.99M");
    expect(fmtTokens(999_995_000)).toBe("1B");
    expect(fmtTokens(999_995_000_000)).toBe("1T");
  });

  it("handles non-finite, negative, and integer-trailing-zero edge cases", () => {
    expect(fmtTokens(null)).toBe("0");
    expect(fmtTokens(undefined)).toBe("0");
    expect(fmtTokens(Number.NaN)).toBe("0");
    expect(fmtTokens(Number.POSITIVE_INFINITY)).toBe("0");
    expect(fmtTokens(Number.NEGATIVE_INFINITY)).toBe("0");
    expect(fmtTokens(-0.4)).toBe("0");
    expect(fmtTokens(-1_800_000_000)).toBe("-1.8B");
    expect(fmtTokens(100)).toBe("100");
    expect(fmtTokens(100_000)).toBe("100k");
    expect(fmtTokens(100_000_000)).toBe("100M");
    expect(fmtTokens(100_000_000_000)).toBe("100B");
  });
});

describe("dashboard formatters", () => {
  it("formats cost with separators and no false precision", () => {
    expect(fmtCost(0)).toBe("$0");
    expect(fmtCost(0.0018)).toBe("<$0.01");
    expect(fmtCost(0.088)).toBe("$0.09");
    expect(fmtCost(1335.5768)).toBe("$1,335.58");
  });

  it("formats active time in minutes, then hours", () => {
    expect(fmtHours(0)).toBe("0");
    expect(fmtHours(20_000)).toBe("<1m");
    expect(fmtHours(42 * 60_000)).toBe("42m");
    expect(fmtHours(3_600_000)).toBe("1.0h");
    expect(fmtHours(859_278_689)).toBe("238.7h");
  });

  it("scales tool durations and marks missing ones", () => {
    expect(fmtDuration(null)).toBe("–");
    expect(fmtDuration(17.9)).toBe("18ms");
    expect(fmtDuration(999.6)).toBe("1.0s");
    expect(fmtDuration(12_111)).toBe("12.1s");
    expect(fmtDuration(59_990)).toBe("1.0m");
  });

  it("formats calendar days without timezone drift", () => {
    expect(fmtDay("2026-12-09")).toBe("Dec 9");
    expect(fmtDay("2026-12-09", { weekday: true })).toBe("Wed, Dec 9");
  });
});
