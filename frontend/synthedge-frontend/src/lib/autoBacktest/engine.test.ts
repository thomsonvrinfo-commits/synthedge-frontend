import { test, assert } from "vitest";
import { Candle, resample, runBacktest } from "./engine";

// [open, high, low, close]
type Row = [number, number, number, number];
const toCandles = (rows: Row[]): Candle[] =>
  rows.map(([open, high, low, close], i) => ({ time: i * 3600, open, high, low, close }));
const mirror = (cs: Candle[], K: number): Candle[] =>
  cs.map((c) => ({ time: c.time, open: K - c.open, high: K - c.low, low: K - c.high, close: K - c.close }));
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} !~ ${b}`);

// Path: swing high 14 (idx3) -> pullback low 10 (idx6, the zone candle)
// -> breaks 14 at idx9 -> peaks 15.5 (idx11) -> falls back to retest the zone.
const base: Row[] = [
  [10, 11, 9.5, 10.5],
  [10.5, 12, 10, 11.5],
  [11.5, 13, 11, 12.5],
  [12.5, 14, 12, 13], // swing high 14
  [13, 13.5, 12, 12.2],
  [12.2, 12.8, 11, 11.2],
  [11.2, 11.6, 10.0, 10.4], // zone candle (high 11.6, low 10.0)
  [10.4, 11.5, 10.3, 11.2],
  [11.2, 12.8, 11.0, 12.6],
  [12.6, 14.5, 12.4, 14.2], // closes above 14 -> BOS up
  [14.2, 15, 13.8, 14.8],
  [14.8, 15.5, 14.0, 14.2], // the new HH (15.5)
  [14.2, 14.5, 12.5, 12.8],
  [12.8, 13.0, 11.5, 11.7], // low 11.5 <= entry 11.76 -> filled
  [11.7, 12.5, 11.4, 12.3],
  [12.3, 13.5, 12.2, 13.4],
];

test("uptrend: BOS, zone, retest, take profit", () => {
  const cs = toCandles([...base, [13.4, 15.6, 13.3, 15.4]]);
  const r = runBacktest(cs, { swingLen: 2 });
  assert.equal(r.setups.length, 1);
  assert.equal(r.trades.length, 1);
  const s = r.setups[0];
  assert.equal(s.direction, "buy");
  assert.equal(s.zoneIndex, 6);
  assert.equal(s.bosIndex, 9);
  near(s.entry, 11.76); // 11.6 + 10% of range 1.6
  near(s.sl, 9.84);
  const t = r.trades[0];
  assert.equal(t.entryIndex, 13);
  near(t.tp, 15.5);
  assert.equal(t.result, "win");
  assert.equal(t.exitIndex, 16);
  near(t.r as number, (15.5 - 11.76) / (11.76 - 9.84));
});

test("downtrend is the exact mirror", () => {
  const up = toCandles([...base, [13.4, 15.6, 13.3, 15.4]]);
  const a = runBacktest(up, { swingLen: 2 });
  const b = runBacktest(mirror(up, 30), { swingLen: 2 });
  assert.equal(b.trades.length, 1);
  assert.equal(b.setups[0].direction, "sell");
  assert.equal(b.trades[0].result, "win");
  near(b.trades[0].r as number, a.trades[0].r as number);
  near(b.trades[0].tp, 30 - 15.5);
});

test("falls through the zone: loss, then the flip creates a sell setup", () => {
  const cs = toCandles([...base.slice(0, 14), [11.7, 11.9, 9.5, 9.7]]);
  const r = runBacktest(cs, { swingLen: 2 });
  assert.equal(r.trades[0].result, "loss");
  assert.equal(r.trades[0].r, -1);
  assert.equal(r.setups.length, 2);
  assert.equal(r.setups[1].direction, "sell"); // break below swing low 10 -> supply zone
  assert.equal(r.setups[1].status, "pending");
});

test("zone dies if price breaks structure again before the retest", () => {
  const rows: Row[] = [
    ...base.slice(0, 11),
    [14.8, 15.5, 14.0, 14.2],
    [14.2, 15.2, 14.1, 15.0],
    [15.0, 15.4, 14.5, 15.3],
    [15.3, 16.5, 15.2, 16.4], // breaks 15.5 without ever pulling back to 11.76
  ];
  const r = runBacktest(toCandles(rows), { swingLen: 2 });
  assert.equal(r.setups[0].status, "expired");
  assert.equal(r.trades.length, 0);
});

test("no look-ahead: a straight-line rally has no confirmed swings, so no setups", () => {
  const rows: Row[] = Array.from({ length: 40 }, (_, i): Row => [i, i + 1, i - 0.5, i + 0.8]);
  const r = runBacktest(toCandles(rows), { swingLen: 3 });
  assert.equal(r.setups.length, 0);
});

test("same candle hits SL and TP: counted as a loss", () => {
  const rows: Row[] = [...base.slice(0, 13), [12.8, 15.6, 9.0, 10.0]];
  const r = runBacktest(toCandles(rows), { swingLen: 2 });
  // fills on idx 13 (low <= entry) and the same candle pierces SL -> loss
  assert.equal(r.trades[0].result, "loss");
});

test("minRR skips poor setups", () => {
  const cs = toCandles([...base, [13.4, 15.6, 13.3, 15.4]]);
  const r = runBacktest(cs, { swingLen: 2, minRR: 5 });
  assert.equal(r.trades.length, 0);
  assert.equal(r.setups[0].status, "skipped");
});

test("stats add up", () => {
  const cs = toCandles([...base, [13.4, 15.6, 13.3, 15.4]]);
  const s = runBacktest(cs, { swingLen: 2 }).stats;
  assert.equal(s.wins, 1);
  assert.equal(s.losses, 0);
  assert.equal(s.winRate, 1);
  assert.equal(s.profitFactor, Infinity);
  assert.equal(s.maxDrawdownR, 0);
});

test("resample M1 to H1", () => {
  const m1: Candle[] = [];
  for (let i = 0; i < 120; i++) m1.push({ time: i * 60, open: i, high: i + 2, low: i - 1, close: i + 1 });
  const h1 = resample(m1, 3600);
  assert.equal(h1.length, 2);
  assert.equal(h1[0].open, 0);
  assert.equal(h1[0].high, 61);
  assert.equal(h1[0].low, -1);
  assert.equal(h1[0].close, 60);
  assert.equal(h1[1].time, 3600);
});
