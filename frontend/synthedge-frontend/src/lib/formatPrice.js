import { SYMBOL_SPECS } from "@/lib/symbolSpecs";
import { priceDecimals } from "@/lib/chartEngine";

/**
 * Format a price for DISPLAY using the symbol's real precision (e.g. Volatility 75 → 2 decimals).
 * Falls back to a magnitude-based guess for unknown symbols. Stored values are never rounded —
 * only what the user sees — so P/L and R maths keep full precision.
 */
export function formatPrice(price, symbol) {
  if (price === null || price === undefined || price === "") return "";
  const n = Number(price);
  if (!Number.isFinite(n)) return String(price);
  const digits = SYMBOL_SPECS[symbol]?.digits ?? priceDecimals(n);
  return n.toFixed(digits);
}
