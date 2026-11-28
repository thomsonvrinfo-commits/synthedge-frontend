/**
 * Shared trade-outcome maths — the single place that decides what a trade's
 * result and realized R are.
 *
 * Rules (see PATCH_NOTES.md, items 5/8/12):
 *  - A trade's RESULT depends on where it exited versus where it entered, NOT on
 *    which order closed it. A stop that was moved above entry and then hit is a
 *    WIN (locked-in profit), not a loss.
 *  - Realized R is measured against the ORIGINAL risk (entry → initial SL), which
 *    is frozen when the trade activates, so dragging the SL never rewrites it.
 *  - "Planned RR" (target distance / original risk) is a separate number from
 *    realized R and must never be mixed with it.
 */

/** |profit| below this fraction of the original risk counts as breakeven. */
export const BREAKEVEN_TOLERANCE_R = 0.05;

const round2 = (n) => parseFloat(Number(n).toFixed(2));

/** "Buy" → 1, anything else → -1 */
export const directionSign = (direction) => (direction === "Buy" ? 1 : -1);

/**
 * Classify an exit.
 * @param diff        signed price difference in the trade's favour (exit - entry, flipped for sells)
 * @param initialRisk |entry - initialSL| in price units
 * @returns "Win" | "Loss" | "Breakeven"
 */
export function classifyResult(diff, initialRisk) {
  const tol = Math.abs(initialRisk || 0) * BREAKEVEN_TOLERANCE_R;
  if (diff > tol) return "Win";
  if (diff < -tol) return "Loss";
  return "Breakeven";
}

/**
 * Compute the full outcome of an exit.
 * Returns { diff, initialRisk, realizedR, plannedRR, result }.
 */
export function computeExitOutcome({ direction, entry, exitPrice, initialSl, tp }) {
  const diff = (exitPrice - entry) * directionSign(direction);
  const initialRisk = Math.abs(entry - initialSl);
  const plannedReward = Math.abs(tp - entry);
  return {
    diff,
    initialRisk,
    realizedR: initialRisk > 0 ? round2(diff / initialRisk) : 0,
    plannedRR: initialRisk > 0 ? round2(plannedReward / initialRisk) : 0,
    result: classifyResult(diff, initialRisk),
  };
}

/**
 * Realized R for any stored trade.
 *  - Uses the stored value when present (new trades).
 *  - Legacy replay trades never had it persisted (the column did not exist), but the
 *    old engine's rule was Win → planned RR, Loss → -1R, so we reconstruct exactly that.
 *  - Returns null when it cannot be known (e.g. a manual journal entry with no outcome in R).
 */
export function realizedROf(t) {
  const stored = t?.realizedR ?? t?.realized_r;
  if (stored != null && stored !== "" && Number.isFinite(Number(stored))) return Number(stored);
  const planned = t?.rr ?? t?.risk_reward_ratio;
  if (t?.result === "Loss") return -1;
  if (t?.result === "Breakeven") return 0;
  if (t?.result === "Win" && planned != null && Number.isFinite(Number(planned))) return Number(planned);
  return null;
}

/** Aggregate R statistics over a trade list. */
export function computeRStats(trades) {
  const rs = [];
  for (const t of trades || []) {
    const r = realizedROf(t);
    if (r != null) rs.push(r);
  }
  const wins = rs.filter((r) => r > BREAKEVEN_TOLERANCE_R);
  const losses = rs.filter((r) => r < -BREAKEVEN_TOLERANCE_R);
  const sum = (a) => a.reduce((s, v) => s + v, 0);
  const avgWinR = wins.length ? sum(wins) / wins.length : 0;
  const avgLossR = losses.length ? Math.abs(sum(losses) / losses.length) : 0;
  const avgR = rs.length ? sum(rs) / rs.length : 0;
  return {
    realizedCount: rs.length,
    totalR: round2(sum(rs)),
    avgR: round2(avgR),          // == expectancy in R (mean realized R per trade)
    avgWinR: round2(avgWinR),
    avgLossR: round2(avgLossR),
    expectancyR: round2(avgR),
  };
}
