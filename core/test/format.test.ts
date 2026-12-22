import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fmtTokens } from "../src/format.ts";

describe("fmtTokens", () => {
  it("formats basic values across raw, k, and M ranges", () => {
    assert.equal(fmtTokens(0), "0");
    assert.equal(fmtTokens(42), "42");
    assert.equal(fmtTokens(999), "999");
    assert.equal(fmtTokens(1_000), "1k");
    assert.equal(fmtTokens(1_500), "1.5k");
    assert.equal(fmtTokens(1_000_000), "1M");
    assert.equal(fmtTokens(8_850_000), "8.85M");
    assert.equal(fmtTokens(523_300_000), "523.3M");
  });

  it("formats billions including screenshot totals", () => {
    assert.equal(fmtTokens(1_000_000_000), "1B");
    assert.equal(fmtTokens(1_800_000_000), "1.8B");
    assert.equal(fmtTokens(2_168_080_000), "2.17B");
    assert.equal(fmtTokens(3_928_020_000), "3.93B");
    assert.equal(fmtTokens(7_057_730_000), "7.06B");
  });

  it("formats higher short-scale denominations", () => {
    assert.equal(fmtTokens(1e12), "1T");
    assert.equal(fmtTokens(1.8e12), "1.8T");
    assert.equal(fmtTokens(1e15), "1Q");
    assert.equal(fmtTokens(2.5e15), "2.5Q");
    assert.equal(fmtTokens(1e18), "1Qi");
    assert.equal(fmtTokens(1e21), "1Sx");
    assert.equal(fmtTokens(1e24), "1Sp");
    assert.equal(fmtTokens(1e27), "1Oc");
  });

  it("rolls over units on rounding boundaries", () => {
    assert.equal(fmtTokens(999.5), "1k");
    assert.equal(fmtTokens(999_949), "999.9k");
    assert.equal(fmtTokens(999_950), "1M");
    assert.equal(fmtTokens(999_994_999), "999.99M");
    assert.equal(fmtTokens(999_995_000), "1B");
    assert.equal(fmtTokens(999_995_000_000), "1T");
  });

  it("handles non-finite, negative, and integer-trailing-zero edge cases", () => {
    assert.equal(fmtTokens(null), "0");
    assert.equal(fmtTokens(undefined), "0");
    assert.equal(fmtTokens(Number.NaN), "0");
    assert.equal(fmtTokens(Number.POSITIVE_INFINITY), "0");
    assert.equal(fmtTokens(Number.NEGATIVE_INFINITY), "0");
    assert.equal(fmtTokens(-0.4), "0");
    assert.equal(fmtTokens(-1_800_000_000), "-1.8B");
    assert.equal(fmtTokens(100), "100");
    assert.equal(fmtTokens(100_000), "100k");
    assert.equal(fmtTokens(100_000_000), "100M");
    assert.equal(fmtTokens(100_000_000_000), "100B");
  });
});
