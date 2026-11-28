/**
 * Time-anchoring for chart objects (drawings AND replay trades).
 *
 * Objects live in candle-INDEX space while a timeframe is loaded (cheap to draw), but an index only
 * means something relative to one specific candle array. When the timeframe changes (or the session
 * is saved and reloaded) the array changes, so the same index points at a different moment — which is
 * why rectangles / positions jumped to the wrong place or vanished.
 *
 * Fix, MT5-style: before the array changes, convert EVERY index the object holds into a real
 * timestamp (kept in `object.timeAnchor`); after the new array loads, convert the timestamps back
 * into indexes for that array. Times are fractional-candle accurate and may lie outside the loaded
 * window (they simply map to indexes off-screen instead of snapping to the edge).
 *
 * Handles every shape the app creates:
 *   absIndex                      (hline anchor, vline, text, ray)
 *   startIndex / endIndex         (legacy lines)
 *   p1 / p2 { absIndex }          (rectangle, trendline, fib …)
 *   points[] { absIndex }         (paths)
 *   startAbsIndex / placedAtIndex (position tool)  + widthCandles (kept as a DURATION)
 *   entryIndex / exitIndex        (replay-trade lifecycle)
 */

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** Candle open time in epoch seconds. */
export function candleTime(c) {
  if (!c) return NaN;
  if (isNum(c.epoch)) return c.epoch;
  if (isNum(c.timestamp)) return c.timestamp;
  const t = Date.parse(c.time);
  return Number.isFinite(t) ? t / 1000 : NaN;
}

/** Seconds per candle — passed in, or inferred from the first two candles. */
function inferTf(candles, tfSec) {
  if (isNum(tfSec) && tfSec > 0) return tfSec;
  if (candles.length > 1) {
    const d = candleTime(candles[1]) - candleTime(candles[0]);
    if (d > 0) return d;
  }
  return 60;
}

/**
 * Candle index (possibly fractional / out of range) → epoch seconds.
 * Beyond either end the time is extrapolated at one candle-width per index.
 */
export function indexToTime(index, candles, tfSec) {
  const n = candles.length;
  const tf = inferTf(candles, tfSec);
  if (index >= n - 1) return candleTime(candles[n - 1]) + (index - (n - 1)) * tf;
  if (index <= 0) return candleTime(candles[0]) + index * tf;
  const lo = Math.floor(index);
  const t0 = candleTime(candles[lo]);
  const t1 = candleTime(candles[lo + 1]);
  const span = Number.isFinite(t1 - t0) && t1 > t0 ? t1 - t0 : tf;   // tolerate gaps
  return t0 + (index - lo) * span;
}

/**
 * Epoch seconds → candle index (fractional, possibly out of range) for the given candle array.
 * Binary search for the last candle opening at or before `t`.
 */
export function timeToIndex(t, candles, tfSec) {
  const n = candles.length;
  const tf = inferTf(candles, tfSec);
  const first = candleTime(candles[0]);
  const last = candleTime(candles[n - 1]);
  if (t >= last) return (n - 1) + (t - last) / tf;
  if (t <= first) return (t - first) / tf;
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (candleTime(candles[mid]) <= t) lo = mid; else hi = mid - 1;
  }
  const t0 = candleTime(candles[lo]);
  const t1 = candleTime(candles[lo + 1]);
  const span = Number.isFinite(t1 - t0) && t1 > t0 ? t1 - t0 : tf;
  return lo + (t - t0) / span;
}

const TOP_LEVEL_INDEX_KEYS = ["absIndex", "startIndex", "endIndex", "startAbsIndex", "placedAtIndex", "entryIndex", "exitIndex"];

/** Replace every candle index on `object` with a timestamp stored in `object.timeAnchor`. */
export function anchorObjectToTime(object, candles, tfSec) {
  if (!object || !candles || candles.length === 0) return object;
  const tf = inferTf(candles, tfSec);
  const toT = (i) => indexToTime(i, candles, tf);

  const T = {};
  for (const k of TOP_LEVEL_INDEX_KEYS) {
    if (isNum(object[k])) T[k] = toT(object[k]);
  }
  if (object.p1 && isNum(object.p1.absIndex)) T.p1 = toT(object.p1.absIndex);
  if (object.p2 && isNum(object.p2.absIndex)) T.p2 = toT(object.p2.absIndex);
  if (Array.isArray(object.points)) {
    T.points = object.points.map(p => (p && isNum(p.absIndex) ? toT(p.absIndex) : null));
  }
  // Width is a duration, not a position: 120 H1 candles is 120 hours on any timeframe.
  if (isNum(object.widthCandles)) T.widthSeconds = object.widthCandles * tf;

  return { ...object, timeAnchor: T };
}

/** Convert `object.timeAnchor` back into indexes for the (new) candle array. */
export function reanchorObjectToIndex(object, candles, tfSec) {
  if (!object || !object.timeAnchor || !candles || candles.length === 0) return object;
  const tf = inferTf(candles, tfSec);
  const toI = (t) => timeToIndex(t, candles, tf);
  const T = object.timeAnchor;

  const restored = { ...object };
  delete restored.timeAnchor;

  for (const k of TOP_LEVEL_INDEX_KEYS) {
    if (isNum(T[k])) restored[k] = toI(T[k]);
  }
  if (isNum(T.p1) && restored.p1) restored.p1 = { ...restored.p1, absIndex: toI(T.p1) };
  if (isNum(T.p2) && restored.p2) restored.p2 = { ...restored.p2, absIndex: toI(T.p2) };
  if (Array.isArray(T.points) && Array.isArray(restored.points)) {
    restored.points = restored.points.map((p, k) =>
      (isNum(T.points[k]) ? { ...p, absIndex: toI(T.points[k]) } : p)
    );
  }
  if (isNum(T.widthSeconds)) restored.widthCandles = Math.max(1, T.widthSeconds / tf);

  return restored;
}
