/**
 * src/api/usage.ts
 *
 * First-party product analytics (see workers/entities/src/handlers/usage.ts).
 *   trackUsage()    fire-and-forget: records one event for the signed-in user. Never throws and never
 *                   blocks the UI, so a failed analytics call cannot break a feature.
 *   getUsageStats() admin-only aggregates for the Auto-Backtest feature.
 *
 * BACKEND CONTRACT:
 *   POST /usage/events   { event: string, props?: object } -> { ok: true }
 *   GET  /usage/stats?days=30                              -> UsageStats (403 unless admin)
 */
import { apiClient } from "@/api/client";

export function trackUsage(event: string, props: Record<string, unknown> = {}): void {
  try {
    apiClient.post("/usage/events", { event, props }).catch(() => {});
  } catch {
    /* analytics must never break the app */
  }
}

export interface UsageCount {
  value: string | number | null;
  runs: number;
  users: number;
}

export interface UsageStats {
  window_days: number;
  totals: { runs: number; users: number };
  funnel: { event: string; events: number; users: number }[];
  runs_per_day: { day: string; runs: number; users: number }[];
  by_symbol: UsageCount[];
  by_entry_tf: UsageCount[];
  by_target: UsageCount[];
  by_swing_len: UsageCount[];
  by_plan: UsageCount[];
  results: { runs: number; runs_with_positive_avg_r: number; mean_avg_r: number | null; mean_trades: number | null };
  top_users: { email: string; runs: number; last_run: string }[];
}

export async function getUsageStats(days = 30): Promise<UsageStats> {
  return apiClient.get<UsageStats>("/usage/stats", { query: { days } });
}
