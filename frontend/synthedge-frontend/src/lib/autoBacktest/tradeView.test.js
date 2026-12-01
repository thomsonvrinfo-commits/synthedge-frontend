import { describe, it, expect } from "vitest";
import { runBacktest } from "./engine";
import { runMtf } from "./mtf";
import { buildTradeView } from "./tradeView";

function rng(seed) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296); }
function walk(n, seed, step = 3600) {
  const r = rng(seed); const out = []; let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p, c = o + (r() - 0.5) * 2, h = Math.max(o, c) + r() * 0.8, l = Math.min(o, c) - r() * 0.8;
    out.push({ time: i * step, open: o, high: h, low: l, close: c }); p = c;
  }
  return out;
}
// M5 candles that aggregate exactly to the H1 candles (12 per hour, flat path through the extremes)
function split(h1) {
  const out = [];
  for (const c of h1) {
    const path = [c.open, c.high, c.low, c.close];
    for (let k = 0; k < 12; k++) {
      const a = k === 0 ? c.open : path[Math.min(3, Math.floor(k / 4))];
      const b = k === 11 ? c.close : path[Math.min(3, Math.floor((k + 1) / 4))];
      out.push({ time: c.time + k * 300, open: a, close: b, high: Math.max(a, b, k === 4 ? c.high : -Infinity), low: Math.min(a, b, k === 8 ? c.low : Infinity) });
    }
  }
  return out;
}

describe("buildTradeView", () => {
  it("H1 trades: indexes stay inside the window and point at the right candles", () => {
    const h1 = walk(3000, 5);
    const res = runBacktest(h1, { tpR: 4 });
    expect(res.trades.length).toBeGreaterThan(5);
    const setups = new Map(res.setups.map((s) => [s.id, s]));
    for (const t of res.trades.slice(0, 40)) {
      const v = buildTradeView(t, setups.get(t.setupId), h1, null);
      const n = v.main.candles.length;
      expect(v.zoom).toBeNull();
      expect(v.main.entryIndex).toBeGreaterThanOrEqual(0);
      expect(v.main.entryIndex).toBeLessThan(n);
      expect(h1[Math.round((v.main.t0 - h1[0].time) / 3600) + v.main.entryIndex].time).toBe(t.entryTime);
      if (v.main.exitIndex !== null) expect(v.main.exitIndex).toBeLessThan(n);
      expect(v.main.zone.i0).toBeLessThanOrEqual(v.main.zone.i1);
    }
  });
  it("M5 trades: has a zoom window around the entry", () => {
    const h1 = walk(1500, 9);
    const m5 = split(h1);
    const res = runMtf(h1, m5, {}, 0);
    expect(res.trades.length).toBeGreaterThan(0);
    const setups = new Map(res.setups.map((s) => [s.id, s]));
    for (const t of res.trades.slice(0, 30)) {
      const v = buildTradeView(t, setups.get(t.setupId), h1, m5);
      expect(v.zoom).not.toBeNull();
      expect(v.zoom.entryIndex).toBeGreaterThanOrEqual(0);
      expect(v.zoom.entryIndex).toBeLessThan(v.zoom.candles.length);
      expect(v.main.entryIndex).toBeLessThan(v.main.candles.length);
    }
  });
});
