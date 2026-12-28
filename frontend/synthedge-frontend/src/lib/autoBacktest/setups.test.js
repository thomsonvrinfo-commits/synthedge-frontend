import { describe, it, expect } from "vitest";
import { runBacktest } from "./engine";
import { describeTrades, filterTrades, groupStats } from "./setups";

function candles(count, seed = 7) {
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  let price = 1000;
  return Array.from({ length: count }, (_, i) => {
    const open = price;
    const close = open + (rnd() - 0.5) * 20;
    price = close;
    return { time: i * 3600, open, close, high: Math.max(open, close) + rnd() * 6, low: Math.min(open, close) - rnd() * 6 };
  });
}

describe("setups", () => {
  const h1 = candles(4000);

  it("tags every trade", () => {
    const result = runBacktest(h1, { tpR: 3 });
    const traits = describeTrades({ result, h1, m5: null });
    expect(traits.size).toBe(result.trades.length);
    for (const t of result.trades) expect(traits.get(t.id).best >= 0).toBe(true);
  });

  it("agrees with the engine's own trend filter", () => {
    const result = runBacktest(h1, { tpR: 3, requireTrend: true });
    const traits = describeTrades({ result, h1, m5: null });
    expect(result.trades.length > 0).toBe(true);
    expect(result.trades.every((t) => traits.get(t.id).trend === "with")).toBe(true);
  });

  it("splits trades into groups that add up", () => {
    const result = runBacktest(h1, { tpR: 3 });
    const traits = describeTrades({ result, h1, m5: null });
    const buys = filterTrades(result.trades, traits, { direction: "buy" });
    const sells = filterTrades(result.trades, traits, { direction: "sell" });
    expect(buys.length + sells.length).toBe(result.trades.length);
    expect(groupStats(buys).n + groupStats(sells).n).toBe(groupStats(result.trades).n);
  });

  it("will not judge a tiny group", () => {
    expect(groupStats([{ result: "win", r: 3, entryTime: 0, exitTime: 1 }]).check).toBe("few");
  });
});
