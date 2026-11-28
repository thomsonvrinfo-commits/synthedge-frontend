import { describe, it, expect } from "vitest";
import { classifyResult, computeExitOutcome, realizedROf, computeRStats } from "@/lib/tradeMetrics";

describe("computeExitOutcome", () => {
  it("BUY: stop moved ABOVE entry and hit is a WIN with positive R (locked-in profit)", () => {
    const o = computeExitOutcome({ direction: "Buy", entry: 100, exitPrice: 105, initialSl: 95, tp: 120 });
    expect(o.result).toBe("Win");
    expect(o.realizedR).toBe(1);        // +5 on 5 of original risk
    expect(o.plannedRR).toBe(4);        // 20 reward / 5 risk — a different number from realized R
  });

  it("SELL: stop moved BELOW entry and hit is a WIN", () => {
    const o = computeExitOutcome({ direction: "Sell", entry: 100, exitPrice: 96, initialSl: 105, tp: 80 });
    expect(o.result).toBe("Win");
    expect(o.realizedR).toBe(0.8);
  });

  it("stop at entry is BREAKEVEN, not a loss", () => {
    const o = computeExitOutcome({ direction: "Buy", entry: 100, exitPrice: 100, initialSl: 95, tp: 120 });
    expect(o.result).toBe("Breakeven");
    expect(o.realizedR).toBe(0);
  });

  it("untouched original stop is a full -1R LOSS", () => {
    const o = computeExitOutcome({ direction: "Buy", entry: 100, exitPrice: 95, initialSl: 95, tp: 120 });
    expect(o.result).toBe("Loss");
    expect(o.realizedR).toBe(-1);
  });

  it("R is measured against the ORIGINAL risk, never a dragged stop", () => {
    // Stop dragged to 99 (1 below entry) then hit: lost 1 on an original risk of 5 → -0.2R, not -1R.
    const o = computeExitOutcome({ direction: "Buy", entry: 100, exitPrice: 99, initialSl: 95, tp: 120 });
    expect(o.realizedR).toBe(-0.2);
  });
});

describe("classifyResult", () => {
  it("uses a small tolerance so a few ticks around entry count as breakeven", () => {
    expect(classifyResult(0.1, 5)).toBe("Breakeven");   // 0.02R
    expect(classifyResult(0.4, 5)).toBe("Win");         // 0.08R
    expect(classifyResult(-0.4, 5)).toBe("Loss");
  });
});

describe("realizedROf (legacy rows had no stored realized R)", () => {
  it("prefers the stored value", () => {
    expect(realizedROf({ realized_r: 1.7, result: "Loss" })).toBe(1.7);
    expect(realizedROf({ realizedR: -0.4, result: "Loss" })).toBe(-0.4);
  });
  it("reconstructs legacy values exactly as the old engine produced them", () => {
    expect(realizedROf({ result: "Win", rr: 3.2 })).toBe(3.2);
    expect(realizedROf({ result: "Loss", rr: 3.2 })).toBe(-1);
    expect(realizedROf({ result: "Breakeven" })).toBe(0);
  });
  it("returns null when it cannot be known", () => {
    expect(realizedROf({})).toBeNull();
  });
});

describe("computeRStats", () => {
  it("expectancy equals the mean realized R (3 wins +2R, 6 losses -1R, 1 breakeven = 0R)", () => {
    const trades = [
      ...Array(3).fill({ realized_r: 2 }),
      ...Array(6).fill({ realized_r: -1 }),
      { realized_r: 0 },
    ];
    const s = computeRStats(trades);
    expect(s.realizedCount).toBe(10);
    expect(s.totalR).toBe(0);
    expect(s.expectancyR).toBe(0);
    expect(s.avgWinR).toBe(2);
    expect(s.avgLossR).toBe(1);
  });
});
