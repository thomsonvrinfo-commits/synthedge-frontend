import { fetchWorkerCandles } from "@/lib/historicalCandles";
import { fetchDerivCandles, SYMBOL_MAP } from "@/lib/derivWebSocket";

const DERIV_MAX = 5000;
const DAY = 86400;
const PARALLEL = 4; // months requested at once, so multi-year periods load in reasonable time
const ATTEMPTS = 3;

// Completed past months never change, so keep them for the session.
const monthCache = new Map();
const MAX_CACHED_CANDLES = 250_000;
let cachedCandles = 0;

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

/** Month starts (epoch) inside the loaded span that have no candles at all. */
export function findMissingMonths(chunks, candles) {
  if (!candles.length) return [];
  const have = new Set(candles.map((c) => { const d = new Date(c.time * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000; }));
  const first = candles[0].time;
  const last = candles[candles.length - 1].time;
  return chunks.filter((ch) => ch.monthEnd >= first && ch.monthStart <= last && !have.has(ch.monthStart)).map((ch) => ch.monthStart);
}

const checkAbort = (signal) => { if (signal?.aborted) throw new DOMException("Cancelled", "AbortError"); };

async function loadMonth(indexName, granularity, ch, signal) {
  const full = ch.from === ch.monthStart && ch.to === ch.monthEnd && ch.monthEnd < Date.now() / 1000 - DAY;
  const key = `${indexName}|${granularity}|${ch.monthStart}`;
  const hit = full ? monthCache.get(key) : null;
  if (hit) return hit;
  for (let attempt = 1; ; attempt++) {
    checkAbort(signal);
    try {
      const rows = (await fetchWorkerCandles(indexName, granularity, ch.from, ch.to)).map(toEngine);
      if (full && rows.length && cachedCandles + rows.length <= MAX_CACHED_CANDLES) {
        monthCache.set(key, rows);
        cachedCandles += rows.length;
      }
      return rows;
    } catch (err) {
      if (attempt >= ATTEMPTS || /session has expired/i.test(err?.message || "")) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * 700));
    }
  }
}

/**
 * Loads candles for a backtest (Premium and trial only): month by month from storage,
 * with live Deriv data filling the recent tail.
 * Returns { candles (engine format), missingMonths }.
 */
export async function loadCandles({ indexName, granularity, fromEpoch, toEpoch, onProgress, signal }) {
  const chunks = monthChunks(fromEpoch, toEpoch);
  const results = new Array(chunks.length);
  let next = 0;
  let done = 0;
  let failed = false;
  const report = () => onProgress?.({ done, total: chunks.length, label: `${done} of ${chunks.length} months` });
  report();

  const work = async () => {
    while (!failed && next < chunks.length) {
      const i = next++;
      try {
        results[i] = await loadMonth(indexName, granularity, chunks[i], signal);
      } catch (err) {
        failed = true;
        throw err;
      }
      done += 1;
      report();
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, chunks.length) }, work));
  checkAbort(signal);

  let all = dedupeSort(results.flat());

  // Fill the recent tail from Deriv when the stored history stops early (only possible for ~5,000 candles).
  const last = all.at(-1)?.time ?? fromEpoch;
  const gap = toEpoch - last;
  const symbol = SYMBOL_MAP[indexName] ?? SYMBOL_MAP[`${indexName} Index`];
  if (symbol && gap > 2 * granularity) {
    const need = Math.ceil(gap / granularity) + 5;
    if (need <= DERIV_MAX) {
      try {
        const recent = await fetchDerivCandles(symbol, granularity, need, toEpoch);
        all = dedupeSort(all.concat(recent.filter((c) => c.epoch > last && c.epoch >= fromEpoch && c.epoch <= toEpoch).map(toEngine)));
      } catch (err) {
        console.warn("Auto-backtest: live tail fill failed, using stored history only:", err);
      }
    }
  }
  return { candles: all, missingMonths: findMissingMonths(chunks, all) };
}

/** Keeps only candles up to `endEpoch` (used so H1 and M5 cover the same period). */
export function trimTo(candles, endEpoch) {
  return candles.filter((c) => c.time <= endEpoch);
}
