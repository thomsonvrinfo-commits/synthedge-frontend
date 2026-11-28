import { describe, it, expect } from "vitest";
import { anchorObjectToTime, reanchorObjectToIndex, indexToTime, timeToIndex } from "@/lib/objectTimeAnchor";

// Build a candle array: `n` candles, `tf` seconds apart, starting at `start` (epoch seconds).
const makeCandles = (n, tf, start) => Array.from({ length: n }, (_, i) => ({ epoch: start + i * tf }));
const H1 = 3600, M30 = 1800;
const T0 = 1_700_000_000;

describe("index <-> time conversion", () => {
  it("round-trips inside the array, between candles, and beyond both ends", () => {
    const c = makeCandles(100, H1, T0);
    for (const i of [0, 10, 33.5, 99, 120, -7]) {
      expect(timeToIndex(indexToTime(i, c, H1), c, H1)).toBeCloseTo(i, 6);
    }
  });
});

describe("timeframe switch (H1 → 30m)", () => {
  // The same moment must land on the right candle after the switch. The 30m array is a different
  // window: it starts 2 days earlier and has twice the resolution — so the same index means a different time.
  const h1  = makeCandles(200, H1,  T0);
  const m30 = makeCandles(800, M30, T0 - 2 * 86400);

  it("a rectangle (p1/p2) keeps its real time position", () => {
    const rect = { id: "r", type: "rect", p1: { price: 100, absIndex: 80 }, p2: { price: 90, absIndex: 120 } };
    const out = reanchorObjectToIndex(anchorObjectToTime(rect, h1, H1), m30, M30);
    const t = (idx, arr, tf) => indexToTime(idx, arr, tf);
    expect(t(out.p2.absIndex, m30, M30)).toBeCloseTo(t(120, h1, H1), 3);
    expect(t(out.p1.absIndex, m30, M30)).toBeCloseTo(t(80, h1, H1), 3);
    expect(out.p1.price).toBe(100);                 // prices are untouched
    expect(out.timeAnchor).toBeUndefined();         // the temporary anchor is cleaned up
  });

  it("a position keeps its start time and its width as a DURATION", () => {
    const pos = { id: "p", type: "position", startAbsIndex: 150, placedAtIndex: 150, widthCandles: 20 };
    const out = reanchorObjectToIndex(anchorObjectToTime(pos, h1, H1), m30, M30);
    expect(indexToTime(out.startAbsIndex, m30, M30)).toBeCloseTo(indexToTime(150, h1, H1), 3);
    expect(out.widthCandles).toBeCloseTo(40, 6);     // 20 hours = 40 half-hour candles
  });

  it("an object outside the new window is NOT snapped to the edge (it stays off-screen, correctly)", () => {
    const old = { id: "x", type: "vline", absIndex: 5 };                       // very early in the H1 array
    const shortM30 = makeCandles(100, M30, T0 + 100 * H1);                    // window far later in time
    const out = reanchorObjectToIndex(anchorObjectToTime(old, h1, H1), shortM30, M30);
    expect(out.absIndex).toBeLessThan(0);
  });

  it("a replay trade's entry/exit indexes follow the same rule", () => {
    const trade = { id: "t", entryIndex: 90, exitIndex: 110, startAbsIndex: 85, state: "tp_hit" };
    const out = reanchorObjectToIndex(anchorObjectToTime(trade, h1, H1), m30, M30);
    expect(indexToTime(out.exitIndex, m30, M30)).toBeCloseTo(indexToTime(110, h1, H1), 3);
    expect(out.state).toBe("tp_hit");
  });

  it("leaves legacy objects (no timeAnchor) untouched", () => {
    const legacy = { id: "l", type: "vline", absIndex: 12 };
    expect(reanchorObjectToIndex(legacy, m30, M30)).toBe(legacy);
  });
});
