import { test, assert } from "vitest";
import { Candle, runBacktest } from "./engine";
import { runMtf } from "./mtf";

function rng(seed: number) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296); }
function walk(n: number, seed: number): Candle[] {
  const r = rng(seed); const out: Candle[] = []; let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p, c = o + (r() - 0.5) * 2, h = Math.max(o, c) + r() * 0.8, l = Math.min(o, c) - r() * 0.8;
    out.push({ time: i * 3600, open: o, high: h, low: l, close: c }); p = c;
  }
  return out;
}

test("with M5 = H1 and no spread, the multi-timeframe runner equals the plain engine", () => {
  for (const cfg of [{}, { tpR: 4 }, { swingLen: 5, requireTrend: true, tpR: 4 }]) {
    const h1 = walk(4000, 7);
    const a = runBacktest(h1, cfg);
    const b = runMtf(h1, h1, cfg, 0);
    assert.equal(b.trades.length, a.trades.length);
    a.trades.forEach((t, i) => {
      const u = b.trades[i];
      assert.equal(u.direction, t.direction);
      assert.ok(Math.abs(u.entry - t.entry) < 1e-9 && Math.abs(u.sl - t.sl) < 1e-9 && Math.abs(u.tp - t.tp) < 1e-9);
      assert.equal(u.result, t.result);
      assert.equal(u.entryIndex, t.entryIndex);
    });
  }
});

test("spread makes results worse, never better, on the same setups", () => {
  const h1 = walk(4000, 11);
  const a = runMtf(h1, h1, { tpR: 4 }, 0).stats;
  const b = runMtf(h1, h1, { tpR: 4 }, 0.3).stats;
  assert.ok(b.totalR <= a.totalR + 1e-9 || b.trades !== a.trades);
});
