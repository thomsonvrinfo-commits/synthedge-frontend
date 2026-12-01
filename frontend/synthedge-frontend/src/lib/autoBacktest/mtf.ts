/**
 * Multi-timeframe entry: structure, BOS and the zone are found on H1 (exactly as in engine.ts),
 * but the ENTRY is refined on M5:
 *   - zone candle = the M5 candle at the bottom (buy) / top (sell) of the impulse, i.e. the extreme
 *     M5 candle inside the H1 zone candle
 *   - entry just beyond that M5 candle, SL just past its other side
 *   - TP = the high (buy) / low (sell) of the move, as before (or a fixed R multiple if tpR > 0)
 * Fills and exits are simulated on M5 candles. `spread` (price units) is charged realistically:
 * buys fill at the ask and sells close at the ask.
 */
import { Candle, Config, DEFAULT_CONFIG, Result, Trade, computeStats, runBacktest } from "./engine";

function lowerBound(cs: Candle[], t: number): number {
  let lo = 0, hi = cs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cs[mid].time < t) lo = mid + 1; else hi = mid; }
  return lo;
}

export function runMtf(h1: Candle[], m5: Candle[], userCfg: Partial<Config> = {}, spread = 0): Result {
  const cfg: Config = { ...DEFAULT_CONFIG, ...userCfg };
  const det = runBacktest(h1, { ...cfg, detectOnly: true });
  const setups = det.setups;
  const trades: Trade[] = [];

  for (const s of setups) {
    const buy = s.direction === "buy";
    const i0 = lowerBound(m5, h1[s.zoneIndex].time);
    const i1 = lowerBound(m5, h1[s.zoneIndex].time + 3600);
    if (i1 <= i0) { s.status = "skipped"; continue; }

    let zi = i0;
    for (let x = i0 + 1; x < i1; x++) {
      if (buy ? m5[x].low <= m5[zi].low : m5[x].high >= m5[zi].high) zi = x;
    }
    const z = m5[zi];
    const buf = (z.high - z.low) * cfg.bufferRatio;
    const entry = buy ? z.high + buf : z.low - buf;
    const sl = buy ? z.low - buf : z.high + buf;
    const risk = Math.abs(entry - sl);
    const bosClose = h1[s.bosIndex].close;
    if (risk <= 0 || (buy ? entry >= bosClose : entry <= bosClose)) { s.status = "skipped"; continue; }

    const start = lowerBound(m5, h1[s.bosIndex].time + 3600);
    const end = s.endIndex === undefined ? m5.length : lowerBound(m5, h1[s.endIndex].time + 3600);

    let f = -1;
    for (let x = start; x < end; x++) {
      if (buy ? m5[x].low <= entry - spread : m5[x].high >= entry) { f = x; break; }
    }
    if (f < 0) { s.status = s.endIndex === undefined ? "pending" : "expired"; continue; }

    let tp: number;
    if (cfg.tpR > 0) tp = buy ? entry + cfg.tpR * risk : entry - cfg.tpR * risk;
    else {
      tp = buy ? -Infinity : Infinity;
      for (let x = zi; x < f; x++) tp = buy ? Math.max(tp, m5[x].high) : Math.min(tp, m5[x].low);
    }
    const reward = buy ? tp - entry : entry - tp;
    if (reward <= 0 || reward / risk < cfg.minRR) { s.status = "skipped"; continue; }

    const t: Trade = {
      id: trades.length + 1, setupId: s.id, direction: s.direction, zoneIndex: zi, entryIndex: f,
      entryTime: m5[f].time, exitIndex: null, exitTime: null, entry, sl, tp, result: "open", r: null,
    };
    trades.push(t);
    s.status = "filled";

    const slHit = (k: Candle) => (buy ? k.low <= sl : k.high >= sl - spread);
    const tpHit = (k: Candle) => (buy ? k.high >= tp : k.low <= tp - spread);
    const close = (x: number, res: "win" | "loss") => {
      t.exitIndex = x; t.exitTime = m5[x].time; t.result = res; t.r = res === "loss" ? -1 : reward / risk;
    };
    if (slHit(m5[f])) { close(f, "loss"); continue; }
    for (let x = f + 1; x < m5.length; x++) {
      if (slHit(m5[x])) { close(x, "loss"); break; }
      if (tpHit(m5[x])) { close(x, "win"); break; }
    }
  }
  return { config: cfg, setups, trades, stats: computeStats(setups, trades) };
}
