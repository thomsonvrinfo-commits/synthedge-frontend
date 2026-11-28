import { describe, it, expect } from "vitest";
import { createReplayTrade, processReplayTrades, computeReplayStats, TRADE_STATES } from "@/lib/tradeStateEngine";

const candle = (o, h, l, c, t = 1000) => ({ open: o, high: h, low: l, close: c, time: t });

// Place a BUY at 100, SL 95, TP 120 and activate it with a candle that touches entry.
function activeBuy() {
  const t = createReplayTrade({ id: "t1", direction: "Buy", entry: 100, sl: 95, tp: 120, placedAtIndex: 1, symbol: "Volatility 75 Index", volume: 1 });
  const { updatedTrades } = processReplayTrades([t], candle(101, 102, 99.5, 101), 2);
  expect(updatedTrades[0].state).toBe(TRADE_STATES.ACTIVE);
  return updatedTrades[0];
}

describe("trade lifecycle result", () => {
  it("freezes the original stop when the trade activates", () => {
    expect(activeBuy().initialSl).toBe(95);
  });

  it("untouched stop → Loss, -1R", () => {
    const { newlyCompleted } = processReplayTrades([activeBuy()], candle(100, 100.5, 94, 95), 3);
    const t = newlyCompleted[0];
    expect(t.state).toBe(TRADE_STATES.SL_HIT);
    expect(t.exitReason).toBe("SL");
    expect(t.result).toBe("Loss");
    expect(t.realizedR).toBe(-1);
  });

  it("take profit → Win, realized R equals planned RR", () => {
    const { newlyCompleted } = processReplayTrades([activeBuy()], candle(110, 121, 109, 120), 3);
    const t = newlyCompleted[0];
    expect(t.exitReason).toBe("TP");
    expect(t.result).toBe("Win");
    expect(t.realizedR).toBe(4);
    expect(t.rr).toBe(4);
  });

  it("THE BUG: stop dragged above entry then hit → Win with locked-in profit, not a Loss", () => {
    const moved = { ...activeBuy(), sl: 105 };                       // user drags the stop into profit
    const { newlyCompleted } = processReplayTrades([moved], candle(108, 109, 104, 105), 3);
    const t = newlyCompleted[0];
    expect(t.state).toBe(TRADE_STATES.SL_HIT);                       // it closed on the stop…
    expect(t.exitReason).toBe("SL");
    expect(t.result).toBe("Win");                                    // …but it is a WIN
    expect(t.realizedR).toBe(1);                                     // +5 on the ORIGINAL 5 of risk
    expect(t.exitPrice).toBe(105);
    expect(t.profitLoss).toBeGreaterThan(0);                         // and the P/L agrees with the label
  });

  it("stop moved to entry then hit → Breakeven", () => {
    const moved = { ...activeBuy(), sl: 100 };
    const { newlyCompleted } = processReplayTrades([moved], candle(102, 102.5, 99.9, 100), 3);
    expect(newlyCompleted[0].result).toBe("Breakeven");
    expect(newlyCompleted[0].realizedR).toBe(0);
  });
});

describe("computeReplayStats", () => {
  it("counts wins/losses/breakeven by RESULT and excludes breakeven from the win rate", () => {
    const done = (result, realizedR, rr = 2) => ({ state: result === "Win" ? TRADE_STATES.TP_HIT : TRADE_STATES.SL_HIT, result, realizedR, rr, profitLoss: realizedR });
    const s = computeReplayStats([done("Win", 2), done("Win", 1), done("Loss", -1), done("Breakeven", 0)]);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(1);
    expect(s.breakeven).toBe(1);
    expect(s.winRate).toBe("66.7");     // 2 / (2 + 1)
    expect(s.avgR).toBe(0.5);           // (2 + 1 - 1 + 0) / 4
    expect(s.totalPL).toBe(2);
  });
});
