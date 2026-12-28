/**
 * Turns a finished run into everything the results screen, the PDF and the spreadsheet show,
 * so the three can never disagree.
 */
import { summarize } from "./summary";

export const START_BALANCE = 1000;
export const RISK_PCT = 1;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function fmtDay(epoch) {
  const d = new Date(epoch * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
export function fmtDayTime(epoch) {
  const d = new Date(epoch * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${fmtDay(epoch)}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
export const fmtMonth = (epoch) => { const d = new Date(epoch * 1000); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };

export function fmtPrice(v) {
  const a = Math.abs(v);
  return Number(v).toFixed(a >= 1000 ? 2 : a >= 100 ? 3 : 4);
}

export function fmtMoney(v) {
  const a = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(1)}M`;
  return `${sign}$${Math.round(a).toLocaleString("en-US")}`;
}

export const fmtSignedMoney = (v) => (Math.round(v) === 0 ? "$0" : `${v > 0 ? "+" : ""}${fmtMoney(v)}`);

/** A reward in "times the amount risked", e.g. 5 or 2.4. */
export const fmtTimes = (r) => (Math.abs(r - Math.round(r)) < 0.05 ? String(Math.round(r)) : r.toFixed(1));

export const resultText = (t) => (t.result === "open" ? "Still open" : t.result === "win" ? `Won ${fmtTimes(t.r)}×` : "Lost");

/** Month buckets for periods up to two years, otherwise years. Each value is the balance change. */
export function periodChanges(curve, from, to) {
  const a = new Date(from * 1000);
  const b = new Date(to * 1000);
  const span = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth() + 1;
  const unit = span <= 24 ? "month" : "year";
  const out = [];
  let y = a.getUTCFullYear();
  let m = unit === "month" ? a.getUTCMonth() : 0;
  let i = 1;
  let balance = curve[0].balance;
  while (Date.UTC(y, m, 1) / 1000 <= to) {
    const next = unit === "month" ? Date.UTC(y, m + 1, 1) / 1000 : Date.UTC(y + 1, 0, 1) / 1000;
    const start = balance;
    while (i < curve.length && curve[i].time < next) balance = curve[i++].balance;
    out.push({
      label: unit === "month" ? MONTHS[m] : String(y),
      name: unit === "month" ? `${MONTHS[m]} ${y}` : String(y),
      change: balance - start,
    });
    if (unit === "month") { m += 1; if (m > 11) { m = 0; y += 1; } } else y += 1;
  }
  return { unit, items: out };
}

export function buildReport(result, meta) {
  const summary = summarize(result, { startBalance: START_BALANCE, riskPct: RISK_PCT });
  const trades = [...result.trades].sort((a, b) => a.entryTime - b.entryTime);
  const closed = result.trades.filter((t) => t.result !== "open").sort((a, b) => a.exitIndex - b.exitIndex);

  // Balance after each closed trade, in the order the trades finished.
  const curve = [{ time: meta.coverageStart, balance: START_BALANCE }];
  const balanceAfter = new Map();
  let balance = START_BALANCE;
  for (const t of closed) {
    balance *= 1 + (RISK_PCT / 100) * t.r;
    curve.push({ time: t.exitTime, balance });
    balanceAfter.set(t.id, balance);
  }

  const wins = closed.filter((t) => t.result === "win");
  const avgWin = wins.length ? wins.reduce((s, t) => s + t.r, 0) / wins.length : 0;
  const endBalance = summary.account.endBalance;
  const n = summary.closed;

  let verdict = "This would have broken even";
  if (n === 0) verdict = "No finished trades in this period";
  else if (Math.round(endBalance) > START_BALANCE) verdict = "This would have made money";
  else if (Math.round(endBalance) < START_BALANCE) verdict = "This would have lost money";

  const notes = [];
  if (n > 0) {
    if (n < 30) notes.push(`Only ${n} trades, which is too few to judge. Try a longer period.`);
    else if (n < 100) notes.push(`${n} trades is a small sample. Treat it as a hint, not proof.`);
    else notes.push(`${n} trades is a ${n < 300 ? "fair" : "large"} sample, but it is not proof this will keep working.`);
  }
  const { firstAvgR, secondAvgR, firstN, secondN } = summary.split;
  if (firstN >= 10 && secondN >= 10) {
    if (firstAvgR > 0 && secondAvgR > 0) notes.push("It made money in both the first and second half of the trades.");
    else if (firstAvgR <= 0 && secondAvgR <= 0) notes.push("It did not make money in either half of the trades.");
    else notes.push(`It only made money in the ${firstAvgR > 0 ? "first" : "second"} half of the trades, so the result may be luck.`);
  }

  return {
    meta,
    summary,
    trades,
    balanceAfter,
    curve,
    verdict,
    notes,
    startBalance: START_BALANCE,
    endBalance,
    returnPct: summary.account.returnPct,
    biggestFallPct: summary.account.maxDrawdownPct,
    closed: n,
    open: summary.open,
    wins: wins.length,
    losses: n - wins.length,
    winPct: Math.round(summary.winRate * 100),
    avgWin,
    lossRun: summary.longestLosingStreak,
    periods: periodChanges(curve, meta.coverageStart, meta.coverageEnd),
  };
}
