// The 18 Volatility indices with M1 history in the candles worker (R2).
export const MARKET_NUMBERS = [5, 10, 15, 25, 30, 50, 75, 90, 100];

/** "Volatility 50" or "Volatility 50 (1s)". */
export function marketName(number, oneSecond) {
  return `Volatility ${number}${oneSecond ? " (1s)" : ""}`;
}

export const AUTO_BACKTEST_SYMBOLS = [false, true].flatMap((oneSecond) => MARKET_NUMBERS.map((n) => marketName(n, oneSecond)));

export function parseMarket(symbol) {
  const match = /^Volatility (\d+)( \(1s\))?$/.exec(symbol || "");
  return match ? { number: Number(match[1]), oneSecond: !!match[2] } : { number: 50, oneSecond: false };
}

// Typical spreads in price units, measured from Deriv MT5 exports (Jan 2025 to Nov 2026).
// Only used for the 5-minute entry, and only for the markets that have been measured.
export const DEFAULT_SPREAD = {
  "Volatility 50": 0.028,
  "Volatility 75": 28.77,
  "Volatility 100": 0.52,
};

export function defaultSpreadFor(symbol) {
  return DEFAULT_SPREAD[symbol] ?? 0;
}
