import React from "react";
import { describe, it, expect, vi } from "vitest";

// src/lib/utils.js reads `window` at import time; the tests run in node, so give it a minimal stub first.
vi.hoisted(() => { globalThis.window = { self: {}, top: {} }; });

import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import SettingsPanel from "./SettingsPanel";
import ResultsView from "./ResultsView";
import CandleChart from "./CandleChart";
import EquityChart from "./EquityChart";
import { runBacktest } from "@/lib/autoBacktest/engine";
import { summarize } from "@/lib/autoBacktest/summary";
import { buildTradeView } from "@/lib/autoBacktest/tradeView";

function rng(seed) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296); }
function walk(n, seed) {
  const r = rng(seed); const out = []; let p = 100;
  for (let i = 0; i < n; i++) { const o = p, c = o + (r() - 0.5) * 2; out.push({ time: 1.7e9 + i * 3600, open: o, high: Math.max(o, c) + r() * 0.8, low: Math.min(o, c) - r() * 0.8, close: c }); p = c; }
  return out;
}
const settings = { symbol: "Volatility 50", months: 6, swingLen: 3, targetMode: "fixed", targetR: 4, bufferRatio: 0.1, breakByClose: true, requireTrend: false, skipWide: false, entryTf: "h1", spread: "0.028" };

describe("Auto-Backtest components render", () => {
  it("settings panel (free and pro)", () => {
    for (const isPro of [false, true]) {
      const html = renderToString(<MemoryRouter><SettingsPanel settings={settings} onChange={() => {}} isPro={isPro} running={false} onRun={() => {}} /></MemoryRouter>);
      expect(html).toContain("Run backtest");
      expect(html).toContain(isPro ? "12 mo" : "free plan");
    }
  });
  it("results view with real engine output", () => {
    const h1 = walk(3000, 3);
    const result = runBacktest(h1, { tpR: 4 });
    const run = { result, h1, m5: null, meta: { symbol: "Volatility 50", entryLabel: "H1 entry", coverageStart: h1[0].time, coverageEnd: h1.at(-1).time } };
    const account = { startBalance: 100, riskPct: 1 };
    const html = renderToString(<ResultsView run={run} summary={summarize(result, account)} account={account} onAccountChange={() => {}} />);
    expect(html).toContain("Is it consistent?");
    expect(html).toContain("Show more");
    expect(html).toContain("not financial advice");
  });
  it("candle chart and equity chart", () => {
    const h1 = walk(3000, 3);
    const result = runBacktest(h1, { tpR: 4 });
    const t = result.trades[0];
    const setup = result.setups.find((s) => s.id === t.setupId);
    const v = buildTradeView(t, setup, h1, null);
    const html = renderToString(<CandleChart candles={v.main.candles} t0={v.main.t0} step={v.main.step} zone={v.main.zone} swing={v.main.swing} bosIndex={v.main.bosIndex} direction={v.direction}
      lines={[{ price: v.tp, label: "TP", color: "red" }, { price: v.sl, label: "SL", color: "red", optional: true }]} markers={[{ i: v.main.entryIndex, price: v.entry, color: "black" }]} />);
    expect(html).toContain("<svg");
    expect(renderToString(<EquityChart equityR={[0, 1, 0.5, 2]} highlight={2} />)).toContain("polyline");
  });
});

import UsageStatsView from "./UsageStatsView";
describe("Usage stats view", () => {
  it("renders with data and with an empty period", () => {
    const stats = {
      window_days: 30, totals: { runs: 12, users: 4 },
      funnel: [{ event: "auto_backtest_run", events: 12, users: 4 }, { event: "auto_backtest_locked_click", events: 3, users: 2 }],
      runs_per_day: [{ day: "2026-12-01", runs: 5, users: 3 }, { day: "2026-12-02", runs: 7, users: 2 }],
      by_symbol: [{ value: "Volatility 50", runs: 8, users: 3 }], by_entry_tf: [{ value: "m5", runs: 2, users: 1 }],
      by_target: [{ value: "fixed:4", runs: 9, users: 4 }, { value: "structure", runs: 3, users: 2 }],
      by_swing_len: [{ value: 3, runs: 10, users: 4 }], by_plan: [{ value: 1, runs: 6, users: 2 }, { value: 0, runs: 6, users: 2 }],
      results: { runs: 12, runs_with_positive_avg_r: 5, mean_avg_r: 0.04, mean_trades: 140 },
      top_users: [{ email: "a@example.com", runs: 7, last_run: "2026-12-02T10:00:00Z" }],
    };
    const html = renderToString(<UsageStatsView stats={stats} days={30} onDaysChange={() => {}} />);
    expect(html).toContain("Ran a backtest");
    expect(html).toContain("Fixed 1:4");
    expect(html).toContain("Pro / trial");
    const empty = { ...stats, totals: { runs: 0, users: 0 }, funnel: [], runs_per_day: [], by_symbol: [], by_entry_tf: [], by_target: [], by_swing_len: [], by_plan: [], top_users: [], results: { runs: 0, runs_with_positive_avg_r: 0, mean_avg_r: null, mean_trades: null } };
    expect(renderToString(<UsageStatsView stats={empty} days={7} onDaysChange={() => {}} />)).toContain("No activity yet.");
  });
});
