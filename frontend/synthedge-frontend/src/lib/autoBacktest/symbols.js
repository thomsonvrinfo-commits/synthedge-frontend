// Symbols with M1 history in the candles worker (R2). Names match INDEX_NAME_TO_D1_SYMBOL.
export const AUTO_BACKTEST_SYMBOLS = [
  "Volatility 10",
  "Volatility 25",
  "Volatility 50",
  "Volatility 75",
  "Volatility 100",
];

// Typical spreads in price units, measured from Deriv MT5 exports (Jan 2025 to Nov 2026).
// Spreads vary by broker and over time, so the page lets the user change this.
export const DEFAULT_SPREAD = {
  "Volatility 50": 0.028,
  "Volatility 75": 28.77,
  "Volatility 100": 0.52,
};

export function defaultSpreadFor(symbol) {
  return DEFAULT_SPREAD[symbol] ?? 0;
}
