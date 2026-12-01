/**
 * Builds the chart data for one trade, from the candle arrays kept in memory.
 * H1-entry runs: trade indexes refer to H1 candles.
 * M5-entry runs: trade indexes refer to M5 candles; setups still refer to H1 candles.
 */

const row = (c) => [c.open, c.high, c.low, c.close];

function lowerBound(cs, t) {
  let lo = 0;
  let hi = cs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cs[mid].time < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function buildTradeView(trade, setup, h1, m5) {
  const buy = trade.direction === "buy";
  const useM5 = Array.isArray(m5) && m5.length > 0;
  const hIdx = (t) => lowerBound(h1, Math.floor(t / 3600) * 3600);

  const hEntry = useM5 ? hIdx(m5[trade.entryIndex].time) : trade.entryIndex;
  const hExit = trade.exitIndex === null ? null : useM5 ? hIdx(m5[trade.exitIndex].time) : trade.exitIndex;
  const zoneH1 = setup.zoneIndex;

  const start = Math.max(0, Math.min(setup.brokenSwingIndex, zoneH1) - 4);
  const end = Math.min(h1.length - 1, (hExit ?? hEntry) + 6);
  const swingPrice = buy ? h1[setup.brokenSwingIndex].high : h1[setup.brokenSwingIndex].low;

  const main = {
    t0: h1[start].time,
    step: 3600,
    candles: h1.slice(start, end + 1).map(row),
    zone: { i0: zoneH1 - start, i1: hEntry - start, high: setup.zoneHigh, low: setup.zoneLow },
    swing: { i0: setup.brokenSwingIndex - start, i1: setup.bosIndex - start, price: swingPrice },
    bosIndex: setup.bosIndex - start,
    entryIndex: hEntry - start,
    exitIndex: hExit === null ? null : hExit - start,
  };

  let zoom = null;
  if (useM5) {
    const zs = Math.max(0, trade.entryIndex - 40);
    const ze = Math.min(m5.length - 1, Math.min((trade.exitIndex ?? trade.entryIndex) + 6, trade.entryIndex + 70));
    const z = m5[trade.zoneIndex];
    zoom = {
      t0: m5[zs].time,
      step: 300,
      candles: m5.slice(zs, ze + 1).map(row),
      zone: { i0: 0, i1: ze - zs, high: z.high, low: z.low },
      entryIndex: trade.entryIndex - zs,
      exitIndex: trade.exitIndex !== null && trade.exitIndex <= ze ? trade.exitIndex - zs : null,
    };
  }

  return { direction: trade.direction, result: trade.result, r: trade.r, entry: trade.entry, sl: trade.sl, tp: trade.tp, entryTime: trade.entryTime, exitTime: trade.exitTime, main, zoom };
}
