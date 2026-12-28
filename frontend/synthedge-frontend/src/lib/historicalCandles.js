import { fetchDerivCandles, SYMBOL_MAP } from "@/lib/derivWebSocket";
import { authorizedFetch } from "@/api/client";

const WORKER_BASE_URL = "https://synthedge-candles-api.thomsonvr-info.workers.dev";
const SECONDS_TO_TIMEFRAME = {
  60: "M1",
  300: "M5",
  900: "M15",
  1800: "M30",
  3600: "H1",
  14400: "H4",
  86400: "D1",
};

const MERGE_GAP_TOLERANCE_SECONDS = 3600;

const INDEX_NAME_TO_D1_SYMBOL = {
  "Volatility 5": "Volatility 5 Index",
  "Volatility 10": "Volatility 10 Index",
  "Volatility 15": "Volatility 15 Index",
  "Volatility 25": "Volatility 25 Index",
  "Volatility 30": "Volatility 30 Index",
  "Volatility 50": "Volatility 50 Index",
  "Volatility 75": "Volatility 75 Index",
  "Volatility 90": "Volatility 90 Index",
  "Volatility 100": "Volatility 100 Index",
  "Volatility 5 (1s)": "Volatility 5 (1s) Index",
  "Volatility 10 (1s)": "Volatility 10 (1s) Index",
  "Volatility 15 (1s)": "Volatility 15 (1s) Index",
  "Volatility 25 (1s)": "Volatility 25 (1s) Index",
  "Volatility 30 (1s)": "Volatility 30 (1s) Index",
  "Volatility 50 (1s)": "Volatility 50 (1s) Index",
  "Volatility 75 (1s)": "Volatility 75 (1s) Index",
  "Volatility 90 (1s)": "Volatility 90 (1s) Index",
  "Volatility 100 (1s)": "Volatility 100 (1s) Index",
  "Volatility 5 Index": "Volatility 5 Index",
  "Volatility 10 Index": "Volatility 10 Index",
  "Volatility 15 Index": "Volatility 15 Index",
  "Volatility 25 Index": "Volatility 25 Index",
  "Volatility 30 Index": "Volatility 30 Index",
  "Volatility 50 Index": "Volatility 50 Index",
  "Volatility 75 Index": "Volatility 75 Index",
  "Volatility 90 Index": "Volatility 90 Index",
  "Volatility 100 Index": "Volatility 100 Index",
  "Volatility 100 (1s) Index": "Volatility 100 (1s) Index",
};

export async function fetchWorkerCandles(indexName, granularitySeconds, fromEpoch, toEpoch) {
  const timeframe = SECONDS_TO_TIMEFRAME[granularitySeconds];
  if (!timeframe) {
    throw new Error(`Unsupported granularity for historical data: ${granularitySeconds}s`);
  }

  const d1Symbol = INDEX_NAME_TO_D1_SYMBOL[indexName];
  if (!d1Symbol) {
    throw new Error(`No D1 mapping for index: ${indexName}`);
  }

  const url = new URL(`${WORKER_BASE_URL}/candles`);
  url.searchParams.set("symbol", d1Symbol);
  url.searchParams.set("timeframe", timeframe);
  url.searchParams.set("from", String(fromEpoch));
  url.searchParams.set("to", String(toEpoch));

  // authorizedFetch refreshes the 15-minute access token when needed and retries once on a 401,
  // so a long replay session no longer dies with "Not authenticated".
  const res = await authorizedFetch(url.toString());

  if (res.status === 401) {
    // Only reached if the refresh itself failed — the session really is gone.
    throw new Error("Your session has expired — please log in again to load historical data.");
  }

  // Check the status BEFORE parsing: error pages / timeouts are not always JSON.
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON body */ }

  if (!res.ok || !data?.candles) {
    throw new Error(data?.error || `Failed to load historical candles (HTTP ${res.status})`);
  }

  return data.candles.map(c => ({
    time: new Date(c.timestamp * 1000).toISOString(),
    epoch: c.timestamp,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
  }));
}

/**
 * First and last stored date for a market ({ from, to } in epoch seconds), or null if the
 * server cannot say (for example an older candles worker without /range).
 */
export async function fetchMarketRange(indexName) {
  const d1Symbol = INDEX_NAME_TO_D1_SYMBOL[indexName];
  if (!d1Symbol) return null;
  const url = new URL(`${WORKER_BASE_URL}/range`);
  url.searchParams.set("symbol", d1Symbol);
  try {
    const res = await authorizedFetch(url.toString());
    if (!res.ok) return null;
    const data = await res.json();
    return Number.isFinite(data?.from) ? { from: data.from, to: data.to } : null;
  } catch {
    return null;
  }
}

const DERIV_MAX_CANDLES_PER_CALL = 5000;

// Symbols with no R2/Worker-backed history (forex, gold, Jump/Crash/Boom/Step/Range Break,
// and any volatility variant outside INDEX_NAME_TO_D1_SYMBOL) are served straight from
// Deriv's live API instead of throwing. This is real data for the exact requested window —
// not a fallback/approximation — but it only covers what Deriv's API can return in one call.
async function fetchDerivOnlyCandles(indexName, granularitySeconds, fromEpoch, toEpoch) {
  const symbol = SYMBOL_MAP[indexName];
  if (!symbol) {
    throw new Error(`Unknown index: ${indexName}`);
  }

  const candlesNeeded = Math.ceil((toEpoch - fromEpoch) / granularitySeconds) + 1;
  if (candlesNeeded > DERIV_MAX_CANDLES_PER_CALL) {
    throw new Error(
      `${indexName} has no backfilled history yet — the requested range needs ${candlesNeeded} candles, ` +
      `but live data only covers the most recent ${DERIV_MAX_CANDLES_PER_CALL} candles at this timeframe. ` +
      `Pick a shorter/more recent range, or a lower granularity.`
    );
  }

  console.log("FETCHING LIVE (no Worker backing):", indexName, "->", symbol);
  return fetchDerivCandles(symbol, granularitySeconds, candlesNeeded, toEpoch);
}

export async function fetchMergedCandles(indexName, granularitySeconds, fromEpoch, toEpoch) {
  if (!INDEX_NAME_TO_D1_SYMBOL[indexName]) {
    return fetchDerivOnlyCandles(indexName, granularitySeconds, fromEpoch, toEpoch);
  }

  const historical = await fetchWorkerCandles(indexName, granularitySeconds, fromEpoch, toEpoch);

  const lastHistoricalEpoch = historical.length
    ? historical[historical.length - 1].epoch
    : fromEpoch;

  const gapRemaining = toEpoch - lastHistoricalEpoch;

  if (gapRemaining <= MERGE_GAP_TOLERANCE_SECONDS) {
    return historical;
  }

  const symbol = SYMBOL_MAP[indexName];
  if (!symbol) return historical;

 const candlesNeeded = Math.ceil(gapRemaining / granularitySeconds) + 5;

  let recent = [];
  try {
    recent = await fetchDerivCandles(symbol, granularitySeconds, candlesNeeded);
  } catch (err) {
    console.warn("Deriv gap-fill fetch failed, returning historical-only data:", err);
    return historical;
  }

  const recentFiltered = recent.filter(c => c.epoch > lastHistoricalEpoch);

  return [...historical, ...recentFiltered];
}
