/**
 * SynthEdge auto-backtester: engine (pure logic, zero dependencies).
 *
 * Candles in, trades out. Works on any timeframe; use resample() to go from
 * M1 to H1. No look-ahead: a swing is only "known" swingLen candles after it
 * formed, exactly like when you watch it live in replay.
 *
 * RULES (uptrend shown; downtrend is the exact mirror)
 *  1. Swing high = a candle whose high is above the swingLen candles on each
 *     side (the highest point before price turned down). Swing low = mirror.
 *  2. BOS up = price breaks above the most recent confirmed swing high.
 *     (Each swing can only be broken once.)
 *  3. Zone candle = the lowest-low candle between the broken swing high and
 *     the break (the bottom of the impulsive move). Must come AFTER the
 *     broken swing, otherwise there was no pullback and no setup is made.
 *  4. Entry = just above the zone candle's high (wick included).
 *     SL    = just below the zone candle's low (wick included).
 *     TP    = highest high of the move, from the zone candle up to the
 *             candle before the retest (the HH as it stood at that moment).
 *  5. No confirmation: the moment price touches the entry, the trade is on.
 *  6. Only one live zone at a time. A new BOS before the retest kills the
 *     old zone (expired).
 *  7. If price falls through the zone after entry, that's a loss. The break
 *     of structure that follows creates the opposite setup on its own.
 *
 * CONSERVATIVE CHOICES (a candle can't tell us what happened first):
 *  - If one candle touches both SL and TP, it counts as a loss.
 *  - On the candle where the entry fills, only the SL is checked; TP counts
 *    from the next candle.
 */

export interface Candle {
  time: number; // epoch seconds
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface Config {
  /** Candles on each side needed to confirm a swing. Tune this against your own marks. */
  swingLen: number;
  /** Entry/SL buffer as a fraction of the zone candle's range ("just above / just below"). */
  bufferRatio: number;
  /** true: BOS needs a candle CLOSE beyond the swing. false: a wick is enough. */
  breakByClose: boolean;
  /** Skip trades whose reward:risk is below this (0 = take everything). */
  minRR: number;
  /** Fixed take-profit at this many R (e.g. 4 = 1:4). 0 = use the structure target (the HH/LL). */
  tpR: number;
  /** Only trade breaks that continue the trend (a higher low before a buy, a lower high before a sell). */
  requireTrend: boolean;
  /** Skip setups whose risk (entry to SL) is below / above this many ATRs (0 = off). */
  minRiskAtr: number;
  maxRiskAtr: number;
  /** Only find setups (zone, BOS, how long each stays alive); do not simulate entries. Used for multi-timeframe entries. */
  detectOnly: boolean;
}

export const DEFAULT_CONFIG: Config = {
  swingLen: 3,
  bufferRatio: 0.1,
  breakByClose: true,
  minRR: 0,
  tpR: 0,
  requireTrend: false,
  minRiskAtr: 0,
  maxRiskAtr: 0,
  detectOnly: false,
};

export type Direction = "buy" | "sell";
export type SetupStatus = "pending" | "filled" | "expired" | "skipped";

export interface Setup {
  id: number;
  direction: Direction;
  bosIndex: number;
  brokenSwingIndex: number;
  zoneIndex: number;
  zoneHigh: number;
  zoneLow: number;
  entry: number;
  sl: number;
  status: SetupStatus;
  /** Candle index of the break of structure that killed this setup (detectOnly mode). */
  endIndex?: number;
}

export interface Trade {
  id: number;
  setupId: number;
  direction: Direction;
  zoneIndex: number;
  entryIndex: number;
  entryTime: number;
  exitIndex: number | null;
  exitTime: number | null;
  entry: number;
  sl: number;
  tp: number;
  result: "win" | "loss" | "open";
  /** Result in R (risk units): win = reward:risk, loss = -1, open = null. */
  r: number | null;
}

export interface Stats {
  setups: number;
  expired: number;
  skipped: number;
  trades: number;
  closed: number;
  open: number;
  wins: number;
  losses: number;
  winRate: number; // 0..1
  avgR: number;
  totalR: number;
  profitFactor: number; // Infinity if no losses
  maxDrawdownR: number;
}

export interface Result {
  config: Config;
  setups: Setup[];
  trades: Trade[];
  stats: Stats;
}

interface Swing {
  idx: number;
  price: number;
  used: boolean;
}

export function isSwingHigh(cs: Candle[], i: number, n: number): boolean {
  for (let m = 1; m <= n; m++) {
    if (!(cs[i].high > cs[i - m].high && cs[i].high >= cs[i + m].high)) return false;
  }
  return true;
}

export function isSwingLow(cs: Candle[], i: number, n: number): boolean {
  for (let m = 1; m <= n; m++) {
    if (!(cs[i].low < cs[i - m].low && cs[i].low <= cs[i + m].low)) return false;
  }
  return true;
}

function closeTrade(t: Trade, k: Candle, j: number, result: "win" | "loss"): void {
  t.exitIndex = j;
  t.exitTime = k.time;
  t.result = result;
  t.r = result === "loss" ? -1 : Math.abs(t.tp - t.entry) / Math.abs(t.entry - t.sl);
}

function slHit(t: Trade, k: Candle): boolean {
  return t.direction === "buy" ? k.low <= t.sl : k.high >= t.sl;
}

function tpHit(t: Trade, k: Candle): boolean {
  return t.direction === "buy" ? k.high >= t.tp : k.low <= t.tp;
}

export function runBacktest(candles: Candle[], userCfg: Partial<Config> = {}): Result {
  const cfg: Config = { ...DEFAULT_CONFIG, ...userCfg };
  const n = Math.max(1, Math.floor(cfg.swingLen));

  const setups: Setup[] = [];
  const trades: Trade[] = [];
  // Only the still-open trades are checked on each candle; years of history would be slow otherwise.
  let open: Trade[] = [];
  let pending: Setup | null = null;
  let lastHigh: Swing | null = null;
  let lastLow: Swing | null = null;
  let prevHigh: Swing | null = null;
  let prevLow: Swing | null = null;

  for (let j = 0; j < candles.length; j++) {
    const k = candles[j];

    // 1. Resolve trades that were already open before this candle.
    if (open.length) {
      for (const t of open) {
        if (slHit(t, k)) closeTrade(t, k, j, "loss"); // SL first: conservative
        else if (tpHit(t, k)) closeTrade(t, k, j, "win");
      }
      open = open.filter((t) => t.result === "open");
    }

    // 2. Does this candle retest the live zone?
    if (!cfg.detectOnly && pending && j > pending.bosIndex) {
      const touched = pending.direction === "buy" ? k.low <= pending.entry : k.high >= pending.entry;
      if (touched) {
        const buy = pending.direction === "buy";
        // TP = extreme of the move so far (zone candle .. candle before retest)
        let tp = buy ? -Infinity : Infinity;
        for (let x = pending.zoneIndex; x < j; x++) {
          tp = buy ? Math.max(tp, candles[x].high) : Math.min(tp, candles[x].low);
        }
        const risk = Math.abs(pending.entry - pending.sl);
        if (cfg.tpR > 0) tp = buy ? pending.entry + cfg.tpR * risk : pending.entry - cfg.tpR * risk;
        const reward = buy ? tp - pending.entry : pending.entry - tp;
        if (risk <= 0 || reward <= 0 || reward / risk < cfg.minRR) {
          pending.status = "skipped";
        } else {
          const t: Trade = {
            id: trades.length + 1,
            setupId: pending.id,
            direction: pending.direction,
            zoneIndex: pending.zoneIndex,
            entryIndex: j,
            entryTime: k.time,
            exitIndex: null,
            exitTime: null,
            entry: pending.entry,
            sl: pending.sl,
            tp,
            result: "open",
            r: null,
          };
          trades.push(t);
          pending.status = "filled";
          if (slHit(t, k)) closeTrade(t, k, j, "loss"); // fell straight through the zone
          else open.push(t);
        }
        pending = null;
      }
    }

    // 3. Break of structure on this candle?
    let bull = false;
    let bear = false;
    if (lastHigh && !lastHigh.used) {
      bull = cfg.breakByClose ? k.close > lastHigh.price : k.high > lastHigh.price;
    }
    if (lastLow && !lastLow.used) {
      bear = cfg.breakByClose ? k.close < lastLow.price : k.low < lastLow.price;
    }
    if (bull && bear) {
      bull = false; // one candle broke both ways: ambiguous, ignore it
      bear = false;
    }

    if (bull || bear) {
      const swing = (bull ? lastHigh : lastLow) as Swing;
      swing.used = true;

      // A new BOS before the retest kills the old zone.
      if (pending) {
        pending.status = "expired";
        pending.endIndex = j;
        pending = null;
      }

      // Zone candle: extreme candle between the broken swing and the break.
      let zi = -1;
      for (let x = swing.idx; x <= j; x++) {
        if (zi === -1) zi = x;
        else if (bull ? candles[x].low <= candles[zi].low : candles[x].high >= candles[zi].high) zi = x;
      }

      // Trend filter: a buy needs a higher low behind it, a sell needs a lower high.
      const trendOk =
        !cfg.requireTrend ||
        (bull ? !!(lastLow && prevLow && lastLow.price > prevLow.price) : !!(lastHigh && prevHigh && lastHigh.price < prevHigh.price));

      if (trendOk && zi > swing.idx && zi < j) {
        const z = candles[zi];
        const buf = (z.high - z.low) * cfg.bufferRatio;
        const entry = bull ? z.high + buf : z.low - buf;
        const sl = bull ? z.low - buf : z.high + buf;
        const sensible = bull ? entry < k.close : entry > k.close; // zone must sit behind price
        let sizeOk = true;
        if ((cfg.minRiskAtr > 0 || cfg.maxRiskAtr > 0) && j >= 14) {
          let atr = 0;
          for (let x = j - 13; x <= j; x++) {
            const pc = candles[x - 1].close;
            atr += Math.max(candles[x].high - candles[x].low, Math.abs(candles[x].high - pc), Math.abs(candles[x].low - pc));
          }
          atr /= 14;
          const ra = Math.abs(entry - sl) / atr;
          if (cfg.maxRiskAtr > 0 && ra > cfg.maxRiskAtr) sizeOk = false;
          if (cfg.minRiskAtr > 0 && ra < cfg.minRiskAtr) sizeOk = false;
        }
        if (sizeOk && sensible && Math.abs(entry - sl) > 0) {
          const s: Setup = {
            id: setups.length + 1,
            direction: bull ? "buy" : "sell",
            bosIndex: j,
            brokenSwingIndex: swing.idx,
            zoneIndex: zi,
            zoneHigh: z.high,
            zoneLow: z.low,
            entry,
            sl,
            status: "pending",
          };
          setups.push(s);
          pending = s;
        }
      }
    }

    // 4. Confirm the swing that is now swingLen candles old (no look-ahead).
    const i = j - n;
    if (i >= n) {
      if (isSwingHigh(candles, i, n)) {
        prevHigh = lastHigh;
        lastHigh = { idx: i, price: candles[i].high, used: false };
      }
      if (isSwingLow(candles, i, n)) {
        prevLow = lastLow;
        lastLow = { idx: i, price: candles[i].low, used: false };
      }
    }
  }

  return { config: cfg, setups, trades, stats: computeStats(setups, trades) };
}

export function computeStats(setups: Setup[], trades: Trade[]): Stats {
  const closed = trades
    .filter((t) => t.result !== "open")
    .sort((a, b) => (a.exitIndex as number) - (b.exitIndex as number));
  const wins = closed.filter((t) => t.result === "win");
  const losses = closed.filter((t) => t.result === "loss");
  const sumWin = wins.reduce((s, t) => s + (t.r as number), 0);
  const sumLoss = losses.reduce((s, t) => s + Math.abs(t.r as number), 0);
  const totalR = sumWin - sumLoss;

  let equity = 0;
  let peak = 0;
  let maxDD = 0;
  for (const t of closed) {
    equity += t.r as number;
    if (equity > peak) peak = equity;
    if (peak - equity > maxDD) maxDD = peak - equity;
  }

  return {
    setups: setups.length,
    expired: setups.filter((s) => s.status === "expired").length,
    skipped: setups.filter((s) => s.status === "skipped").length,
    trades: trades.length,
    closed: closed.length,
    open: trades.length - closed.length,
    wins: wins.length,
    losses: losses.length,
    winRate: closed.length ? wins.length / closed.length : 0,
    avgR: closed.length ? totalR / closed.length : 0,
    totalR,
    profitFactor: sumLoss > 0 ? sumWin / sumLoss : sumWin > 0 ? Infinity : 0,
    maxDrawdownR: maxDD,
  };
}

/** Aggregate candles (sorted oldest to newest) into a bigger timeframe, e.g. M1 to H1 = 3600. */
export function resample(candles: Candle[], tfSeconds: number): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  for (const c of candles) {
    const bucket = Math.floor(c.time / tfSeconds) * tfSeconds;
    if (!cur || cur.time !== bucket) {
      if (cur) out.push(cur);
      cur = { time: bucket, open: c.open, high: c.high, low: c.low, close: c.close };
    } else {
      if (c.high > cur.high) cur.high = c.high;
      if (c.low < cur.low) cur.low = c.low;
      cur.close = c.close;
    }
  }
  if (cur) out.push(cur);
  return out;
}
