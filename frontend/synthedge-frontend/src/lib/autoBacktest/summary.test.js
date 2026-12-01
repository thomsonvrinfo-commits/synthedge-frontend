import { describe, it, expect } from "vitest";
import { summarize, reliabilityOf } from "./summary";

const trade = (id, result, r, exitIndex) => ({ id, result, r, exitIndex, entryTime: id * 3600, exitTime: exitIndex * 3600 });
const mkResult = (trades) => {
  const closed = trades.filter((t) => t.result !== "open");
  const wins = closed.filter((t) => t.result === "win");
  const totalR = closed.reduce((s, t) => s + t.r, 0);
  return { trades, stats: { open: trades.length - closed.length, winRate: wins.length / (closed.length || 1), avgR: totalR / (closed.length || 1), totalR, profitFactor: 1.2, maxDrawdownR: 2 } };
};

describe("reliabilityOf", () => {
  it("grades by trade count", () => {
    expect(reliabilityOf(10).level).toBe("too_few");
    expect(reliabilityOf(60).level).toBe("small");
    expect(reliabilityOf(150).level).toBe("moderate");
    expect(reliabilityOf(500).level).toBe("larger");
  });
});

describe("summarize", () => {
  it("builds equity, halves, losing streak and a compounded account", () => {
    const res = mkResult([trade(1, "loss", -1, 1), trade(2, "loss", -1, 2), trade(3, "win", 4, 3), trade(4, "loss", -1, 4), trade(5, "open", null, null)]);
    const s = summarize(res, { startBalance: 100, riskPct: 1 });
    expect(s.closed).toBe(4);
    expect(s.equityR).toEqual([0, -1, -2, 2, 1]);
    expect(s.longestLosingStreak).toBe(2);
    expect(s.split.firstN).toBe(2);
    expect(s.split.firstAvgR).toBe(-1);
    expect(s.split.secondAvgR).toBe(1.5);
    const expected = 100 * 0.99 * 0.99 * 1.04 * 0.99;
    expect(s.account.endBalance).toBeCloseTo(expected, 6);
    expect(s.account.maxDrawdownPct).toBeGreaterThan(1.9);
  });
  it("clamps silly risk values", () => {
    const s = summarize(mkResult([trade(1, "loss", -1, 1)]), { startBalance: 100, riskPct: 500 });
    expect(s.account.endBalance).toBeGreaterThan(0);
  });
});
