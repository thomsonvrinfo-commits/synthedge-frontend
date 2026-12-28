/** Date helpers for the backtest period. Dates are "YYYY-MM-DD" strings in UTC. */
const DAY = 86400;

export const HISTORY_START = "2015-01-01";
export const M5_MAX_DAYS = 186; // about 6 months

export const toDateInput = (epoch) => new Date(epoch * 1000).toISOString().slice(0, 10);
export const startOfDay = (date) => Date.parse(`${date}T00:00:00Z`) / 1000;
export const endOfDay = (date) => startOfDay(date) + DAY - 1;

export const PRESETS = [
  { id: "3m", label: "Last 3 months", months: 3 },
  { id: "1y", label: "Last year", months: 12 },
  { id: "3y", label: "Last 3 years", months: 36 },
  { id: "all", label: "All history", months: null },
];

export function presetRange(preset, now = Date.now() / 1000, firstDate = HISTORY_START) {
  const to = toDateInput(now);
  if (preset.months === null) return { from: firstDate, to };
  const d = new Date(now * 1000);
  d.setUTCMonth(d.getUTCMonth() - preset.months);
  const from = toDateInput(d.getTime() / 1000);
  return { from: from < firstDate ? firstDate : from, to };
}

/** Returns { from, to } in epoch seconds, or { error } with a message for the user. */
export function resolvePeriod({ from, to }, { useM5 = false, firstDate = HISTORY_START, now = Date.now() / 1000 } = {}) {
  if (!from || !to) return { error: "Choose a start date and an end date." };
  const today = toDateInput(now);
  const start = from < firstDate ? firstDate : from;
  const end = to > today ? today : to;
  if (start >= end) return { error: "The start date must be before the end date." };
  const fromEpoch = startOfDay(start);
  const toEpoch = Math.min(endOfDay(end), Math.floor(now));
  if (useM5 && toEpoch - fromEpoch > M5_MAX_DAYS * DAY) {
    return { error: "The 5-minute entry works on up to 6 months. Choose a shorter period or turn it off under More settings." };
  }
  return { from: fromEpoch, to: toEpoch };
}
