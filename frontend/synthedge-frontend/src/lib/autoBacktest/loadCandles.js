import { fetchMergedCandles, fetchWorkerCandles } from "@/lib/historicalCandles";
import { fetchDerivCandles, SYMBOL_MAP } from "@/lib/derivWebSocket";

const FREE_CANDLES = 1000; // the worker serves free plans the latest 1,000 candles
const DERIV_MAX = 5000;
const DAY = 86400;

// Completed past months never change, so keep them for the session.
const monthCache = new Map();

const toEngine = (c) => ({ time: c.epoch, open: c.open, high: c.high, low: c.low, close: c.close });

/** UTC calendar-month windows covering [fromEpoch, toEpoch]. */
export function monthChunks(fromEpoch, toEpoch) {
  const out = [];
  const start = new Date(fromEpoch * 1000);
  let y = start.getUTCFullYear();
  let m = start.getUTCMonth();
  for (;;) {
    const mStart = Date.UTC(y, m, 1) / 1000;
    const mEnd = Date.UTC(y, m + 1, 1) / 1000 - 1;
    if (mStart > toEpoch) break;
    out.push({ from: Math.max(mStart, fromEpoch), to: Math.min(mEnd, toEpoch), monthStart: mStart, monthEnd: mEnd });
    m += 1;
    if (m > 11) { m = 0; y += 1; }
  }
  return out;
}

export function dedupeSort(candles) {
  const byTime = new Map();
  for (const c of candles) byTime.set(c.time, c);
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/**
 * Loads candles for a backtest.
 * Free plan: one call, the latest ~1,000 candles (all the worker allows).
 * Pro: month by month, so no single request is huge, with live Deriv data filling the recent tail.
 * Returns { candles (engine format), coverageStart, coverageEnd }.
 */
export async function loadCandles({ indexName, granularity, fromEpoch, toEpoch, isPro, onProgress, signal }) {
  if (!isPro) {
    onProgress?.({ done: 0, total: 1, label: "Loading recent candles" });
    const rows = await fetchMergedCandles(indexName, granularity, toEpoch - FREE_CANDLES * granularity, toEpoch);
    const candles = dedupeSort(rows.map(toEngine));
    onProgress?.({ done: 1, total: 1, label: "Loaded" });
    return { candles, coverageStart: candles[0]?.time ?? null, coverageEnd: candles.at(-1)?.time ?? null };
  }

  const chunks = monthChunks(fromEpoch, toEpoch);
  const now = Date.now() / 1000;
  let all = [];
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    const ch = chunks[i];
    const label = new Date(ch.from * 1000).toLocaleString("en", { month: "short", year: "numeric", timeZone: "UTC" });
    onProgress?.({ done: i, total: chunks.length, label: `Loading ${label}` });
    const full = ch.from === ch.monthStart && ch.to === ch.monthEnd && ch.monthEnd < now - DAY;
    const key = `${indexName}|${granularity}|${ch.monthStart}`;
    let rows = full ? monthCache.get(key) : null;
    if (!rows) {
      rows = (await fetchWorkerCandles(indexName, granularity, ch.from, ch.to)).map(toEngine);
      if (full) monthCache.set(key, rows);
    }
    all = all.concat(rows);
  }
  all = dedupeSort(all);

  // Fill the recent tail from Deriv when the stored history stops early (only possible for ~5,000 candles).
  const last = all.at(-1)?.time ?? fromEpoch;
  const gap = toEpoch - last;
  const symbol = SYMBOL_MAP[indexName];
  if (symbol && gap > 2 * granularity) {
    const need = Math.ceil(gap / granularity) + 5;
    if (need <= DERIV_MAX) {
      try {
        onProgress?.({ done: chunks.length, total: chunks.length, label: "Loading latest candles" });
        const recent = await fetchDerivCandles(symbol, granularity, need, toEpoch);
        all = dedupeSort(all.concat(recent.filter((c) => c.epoch > last).map(toEngine)));
      } catch (err) {
        console.warn("Auto-backtest: live tail fill failed, using stored history only:", err);
      }
    }
  }
  onProgress?.({ done: chunks.length, total: chunks.length, label: "Loaded" });
  return { candles: all, coverageStart: all[0]?.time ?? null, coverageEnd: all.at(-1)?.time ?? null };
}

/** Keeps only candles up to `endEpoch` (used so H1 and M5 cover the same period). */
export function trimTo(candles, endEpoch) {
  return candles.filter((c) => c.time <= endEpoch);
}
