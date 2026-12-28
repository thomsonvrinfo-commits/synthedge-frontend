import { describe, it, expect } from "vitest";
import { presetRange, resolvePeriod, PRESETS } from "./dates";

const now = Date.UTC(2026, 11, 25, 10) / 1000;

describe("backtest dates", () => {
  it("builds presets", () => {
    expect(presetRange(PRESETS[1], now)).toEqual({ from: "2025-12-25", to: "2026-12-25" });
    expect(presetRange(PRESETS[3], now, "2019-04-01")).toEqual({ from: "2019-04-01", to: "2026-12-25" });
  });
  it("clamps to the market's history and to today", () => {
    const p = resolvePeriod({ from: "2015-01-01", to: "2030-01-01" }, { firstDate: "2019-04-01", now });
    expect(p.from).toBe(Date.UTC(2019, 3, 1) / 1000);
    expect(p.to).toBe(now);
  });
  it("rejects backwards dates and long 5-minute periods", () => {
    expect(resolvePeriod({ from: "2026-05-01", to: "2026-04-01" }, { now }).error).toContain("before");
    expect(resolvePeriod({ from: "", to: "2026-04-01" }, { now }).error).toContain("Choose");
    expect(resolvePeriod({ from: "2025-01-01", to: "2026-01-01" }, { useM5: true, now }).error).toContain("6 months");
  });
});
