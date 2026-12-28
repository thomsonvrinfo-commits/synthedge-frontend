import { useEffect } from "react";
import { syncBroker } from "@/api/broker";
import { queryClientInstance } from "@/lib/query-client";

// Pulls new trades from connected brokers when the app is opened, and again when
// the user comes back to it after being away. Together with the server's daily job
// this means the journal is always at most a few minutes behind for active users
// without polling.
//
// The server throttles too (skips accounts synced in the last ~10 min or in failure
// backoff), so a duplicate call here costs one cheap request and no broker traffic.

const MIN_GAP_MS = 15 * 60 * 1000; // don't even ask more often than this
const STARTUP_DELAY_MS = 3000; // keep it off the critical path of the first paint

const storageKey = (userId) => `synthedge_broker_autosync_at:${userId}`;

let inFlight = false; // one background sync at a time, however many triggers fire (mount, focus, tabs of one page)

async function run(userId) {
  if (inFlight) return;
  inFlight = true;
  try {
    await runOnce(userId);
  } finally {
    inFlight = false;
  }
}

async function runOnce(userId) {
  try {
    const last = Number(localStorage.getItem(storageKey(userId)) || 0);
    if (Date.now() - last < MIN_GAP_MS) return;
    localStorage.setItem(storageKey(userId), String(Date.now()));
  } catch {
    /* storage unavailable: just sync */
  }

  try {
    const { results } = await syncBroker(false);
    const changed = results.some((r) => (r.synced || 0) > 0 || (r.updated || 0) > 0);
    const journaled = results.some((r) => (r.journaled || 0) > 0);
    // Connections always (last-synced / error state); trades only if something changed.
    queryClientInstance.invalidateQueries({ queryKey: ["brokerConnections"] });
    if (changed) queryClientInstance.invalidateQueries({ queryKey: ["brokerTrades"] });
    // New Journal entries were created automatically: refresh the main Journal / KPIs / Dashboard.
    if (journaled) queryClientInstance.invalidateQueries({ queryKey: ["trades"] });
  } catch {
    /* a failed background sync must never bother the user; the Broker tab shows state */
  }
}

export function useBrokerAutoSync(userId) {
  useEffect(() => {
    if (!userId) return undefined;
    const t = setTimeout(() => run(userId), STARTUP_DELAY_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") run(userId);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [userId]);
}
