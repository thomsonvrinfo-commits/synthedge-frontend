/**
 * What made each trade different, so good setups can be told apart from bad ones.
 * The FEATURES are all known BEFORE the entry, so they can be used on a live chart.
 * `best` (how far a trade went in profit) is only known afterwards and is never a filter.
 */
import { isSwingHigh, isSwingLow } from "./engine";
import { START_BALANCE, RISK_PCT } from "./report";

export const MIN_GROUP = 20;

// Each option is [id, full name, short name for the filter tiles].
export const FEATURES = [
  { key: "direction", label: "Buy or sell", short: "Type", options: [["buy", "Buys", "Buy"], ["sell", "Sells", "Sell"]] },
  { key: "trend", label: "Trend", short: "Trend", options: [["with", "With the trend", "With"], ["against", "Not with the trend", "Not with"]] },
  { key: "zone", label: "Zone size", short: "Zone size", options: [["small", "Small zone", "Small"], ["medium", "Medium zone", "Medium"], ["large", "Large zone", "Large"]] },
  { key: "breakout", label: "Candle that broke the level", short: "Break candle", options: [["strong", "Big candle", "Big"], ["weak", "Ordinary candle", "Normal"]] },
  { key: "wait", label: "Time until price came back", short: "Came back after", options: [["quick", "Within 6 hours", "0–6h"], ["day", "6 to 24 hours", "6–24h"], ["late", "Over a day", "1 day+"]] },
];

export const featureText = (key, id) => FEATURES.find((f) => f.key === key)?.options.find((o) => o[0] === id)?.[1] ?? "";

/** Indexes of every swing high and low, oldest first. */
function swings(h1, n) {
  const highs = [];
  const lows = [];
  for (let i = n; i < h1.length - n; i++) {
    if (isSwingHigh(h1, i, n)) highs.push(i);
    if (isSwingLow(h1, i, n)) lows.push(i);
  }
  return { highs, lows };
}

/** The last two entries of a sorted list that are <= max. */
function lastTwo(list, max) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] <= max) lo = mid + 1;
    else hi = mid;
  }
  return lo < 2 ? null : [list[lo - 2], list[lo - 1]];
}

/** Typical candle size over the 14 candles ending at j. */
function typicalSize(h1, j) {
  let sum = 0;
  let count = 0;
  for (let x = Math.max(1, j - 13); x <= j; x++) {
    const pc = h1[x - 1].close;
    sum += Math.max(h1[x].high - h1[x].low, Math.abs(h1[x].high - pc), Math.abs(h1[x].low - pc));
    count++;
  }
  return count ? sum / count : 0;
}

/** Furthest the trade went in its favour before it closed, in times the risk. */
function bestReached(t, candles) {
  if (t.result === "win") return t.r;
  const risk = Math.abs(t.entry - t.sl);
  // The entry candle and the losing candle are left out: we cannot know what happened first inside them.
  const end = t.exitIndex ?? candles.length;
  let best = 0;
  for (let x = t.entryIndex + 1; x < end; x++) {
    const move = t.direction === "buy" ? candles[x].high - t.entry : t.entry - candles[x].low;
    if (move / risk > best) best = move / risk;
  }
  return best;
}

/** Map of trade id -> { direction, trend, zone, breakout, wait, best }. */
export function describeTrades({ result, h1, m5 }) {
  const n = Math.max(1, Math.floor(result.config.swingLen));
  const { highs, lows } = swings(h1, n);
  const setups = new Map(result.setups.map((s) => [s.id, s]));
  const series = m5 ?? h1;
  const out = new Map();

  for (const t of result.trades) {
    const s = setups.get(t.setupId);
    const buy = t.direction === "buy";
    const j = s.bosIndex;
    // Same test as the engine: a buy wants a higher low behind it, a sell a lower high.
    const pair = lastTwo(buy ? lows : highs, j - 1 - n);
    const withTrend = !!pair && (buy ? h1[pair[1]].low > h1[pair[0]].low : h1[pair[1]].high < h1[pair[0]].high);
    const size = typicalSize(h1, j);
    const zone = size ? (s.zoneHigh - s.zoneLow) / size : 0;
    const body = size ? Math.abs(h1[j].close - h1[j].open) / size : 0;
    const hours = (t.entryTime - (h1[j].time + 3600)) / 3600;

    out.set(t.id, {
      direction: t.direction,
      trend: withTrend ? "with" : "against",
      zone: zone < 0.8 ? "small" : zone <= 1.5 ? "medium" : "large",
      breakout: body >= 0.8 ? "strong" : "weak",
      wait: hours < 6 ? "quick" : hours < 24 ? "day" : "late",
      best: bestReached(t, series),
    });
  }
  return out;
}

export function filterTrades(trades, traits, filters) {
  const active = Object.entries(filters).filter(([, v]) => v);
  return trades.filter((t) => active.every(([key, v]) => traits.get(t.id)[key] === v));
}

const average = (list) => (list.length ? list.reduce((s, t) => s + t.r, 0) / list.length : 0);

/** How a group of trades did, including whether it held up over time. */
export function groupStats(trades) {
  const closed = trades.filter((t) => t.result !== "open");
  const wins = closed.filter((t) => t.result === "win").length;
  let balance = START_BALANCE;
  const curve = [balance];
  for (const t of [...closed].sort((a, b) => a.exitTime - b.exitTime)) {
    balance *= 1 + (RISK_PCT / 100) * t.r;
    curve.push(balance);
  }

  const inOrder = [...closed].sort((a, b) => a.entryTime - b.entryTime);
  const half = Math.floor(inOrder.length / 2);
  const first = average(inOrder.slice(0, half));
  const second = average(inOrder.slice(half));
  let check = "few";
  if (closed.length >= MIN_GROUP) check = first > 0 && second > 0 ? "good" : first <= 0 && second <= 0 ? "bad" : "mixed";

  return { n: closed.length, wins, winPct: closed.length ? Math.round((wins / closed.length) * 100) : 0, avgR: average(closed), endBalance: balance, curve, check };
}

export const CHECK_TEXT = {
  few: "Too few trades",
  good: "Profit in both halves",
  bad: "Loss in both halves",
  mixed: "May be luck",
};

export const fmtPerTrade = (r) => (Math.abs(r) < 0.005 ? "0.00×" : `${r > 0 ? "+" : "−"}${Math.abs(r).toFixed(2)}×`);
