/** Turns an engine Result into the numbers the Auto-Backtest page shows. */

export function reliabilityOf(closedCount) {
  if (closedCount < 30) return { level: "too_few", label: "Too few trades to judge", tone: "bad" };
  if (closedCount < 100) return { level: "small", label: "Small sample: treat it as a hint, not proof", tone: "warn" };
  if (closedCount < 300) return { level: "moderate", label: "Moderate sample: useful, still uncertain", tone: "ok" };
  return { level: "larger", label: "Larger sample: more trustworthy", tone: "ok" };
}

const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

/**
 * @param result - Engine Result.
 * @param opts - Account simulation options: startBalance and riskPct.
 */
export function summarize(result, { startBalance = 100, riskPct = 1 } = {}) {
  const closed = result.trades
    .filter((t) => t.result !== "open")
    .sort((a, b) => a.exitIndex - b.exitIndex);
  const n = closed.length;

  const equityR = [0];
  let cum = 0;
  for (const t of closed) {
    cum += t.r;
    equityR.push(cum);
  }

  const half = Math.floor(n / 2);
  const firstHalf = closed.slice(0, half).map((t) => t.r);
  const secondHalf = closed.slice(half).map((t) => t.r);

  let streak = 0;
  let longestLosing = 0;
  for (const t of closed) {
    streak = t.result === "loss" ? streak + 1 : 0;
    if (streak > longestLosing) longestLosing = streak;
  }

  const risk = Math.min(Math.max(riskPct, 0), 50) / 100;
  let balance = startBalance;
  let peak = balance;
  let maxDrawdownPct = 0;

  for (const t of closed) {
    balance *= 1 + risk * t.r;
    if (balance > peak) peak = balance;
    const dd = peak > 0 ? (peak - balance) / peak : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  const s = result.stats;

  return {
    closed: n,
    open: s.open,
    winRate: s.winRate,
    avgR: s.avgR,
    totalR: s.totalR,
    profitFactor: s.profitFactor,
    maxDrawdownR: s.maxDrawdownR,
    longestLosingStreak: longestLosing,
    equityR,
    split: {
      firstAvgR: avg(firstHalf),
      secondAvgR: avg(secondHalf),
      firstN: firstHalf.length,
      secondN: secondHalf.length,
    },
    account: {
      startBalance,
      riskPct: risk * 100,
      endBalance: balance,
      returnPct: (balance / startBalance - 1) * 100,
      maxDrawdownPct: maxDrawdownPct * 100,
    },
    reliability: reliabilityOf(n),
  };
}