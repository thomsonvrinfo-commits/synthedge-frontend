import React, { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, LineChart } from "lucide-react";
import { useProAccess } from "@/hooks/useProAccess";
import { trackUsage } from "@/api/usage";
import SettingsPanel from "@/components/autobacktest/SettingsPanel";
import ResultsView from "@/components/autobacktest/ResultsView";
import { loadCandles, trimTo } from "@/lib/autoBacktest/loadCandles";
import { runAutoBacktest } from "@/lib/autoBacktest/runner";
import { summarize } from "@/lib/autoBacktest/summary";
import { defaultSpreadFor } from "@/lib/autoBacktest/symbols";

const STORAGE_KEY = "synthedge.autobacktest.settings.v1";
const DAY = 86400;
const MIN_H1_CANDLES = 150;

const DEFAULTS = {
  symbol: "Volatility 50",
  months: 6,
  swingLen: 3,
  targetMode: "fixed",
  targetR: 4,
  bufferRatio: 0.1,
  breakByClose: true,
  requireTrend: false,
  skipWide: false,
  entryTf: "h1",
  spread: String(defaultSpreadFor("Volatility 50")),
  startBalance: 100,
  riskPct: 1,
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch { /* storage unavailable */ }
  return { ...DEFAULTS };
}

function toConfig(s) {
  return {
    swingLen: s.swingLen,
    bufferRatio: s.bufferRatio,
    breakByClose: s.breakByClose,
    requireTrend: s.requireTrend,
    tpR: s.targetMode === "fixed" ? s.targetR : 0,
    maxRiskAtr: s.skipWide ? 1.8 : 0,
  };
}

export default function AutoBacktest() {
  const { isPro, isAdmin, isLoading: planLoading } = useProAccess();
  const [settings, setSettings] = useState(loadSettings);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState(null);
  const [run, setRun] = useState(null);
  const abortRef = useRef(null);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
  }, [settings]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const useM5 = isPro && settings.entryTf === "m5";
  const account = { startBalance: settings.startBalance, riskPct: settings.riskPct };
  const summary = useMemo(() => (run ? summarize(run.result, account) : null), [run, settings.startBalance, settings.riskPct]);

  const handleRun = async () => {
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setError(null);
    setRun(null);
    setRunning(true);
    const startedAt = Date.now();
    try {
      const to = Math.floor(Date.now() / 1000);
      const from = to - (isPro ? settings.months : 2) * 30 * DAY;
      const base = { indexName: settings.symbol, fromEpoch: from, toEpoch: to, isPro, signal: ctl.signal };

      const h1Load = await loadCandles({ ...base, granularity: 3600, onProgress: (p) => setProgress({ ...p, stage: useM5 ? "Structure (H1)" : "Candles" }) });
      let h1 = h1Load.candles;
      let m5 = null;
      let coverageEnd = h1Load.coverageEnd;

      if (useM5) {
        const m5Load = await loadCandles({ ...base, granularity: 300, onProgress: (p) => setProgress({ ...p, stage: "Entries (M5)" }) });
        coverageEnd = Math.min(h1Load.coverageEnd ?? 0, m5Load.coverageEnd ?? 0);
        h1 = trimTo(h1, coverageEnd);
        m5 = trimTo(m5Load.candles, coverageEnd);
        if (!m5.length) throw new Error("No M5 candles were available for this period.");
      }
      if (h1.length < MIN_H1_CANDLES) {
        throw new Error("Not enough candles for this symbol and period. Try a longer period or another symbol.");
      }

      setProgress({ stage: "Running", label: "Testing every candle…", done: 1, total: 1 });
      const result = await runAutoBacktest({ h1, m5, config: toConfig(settings), spread: useM5 ? Number(settings.spread) || 0 : 0 });
      const done = summarize(result);
      trackUsage("auto_backtest_run", {
        symbol: settings.symbol,
        months: isPro ? settings.months : 0,
        entry_tf: useM5 ? "m5" : "h1",
        swing_len: settings.swingLen,
        target: settings.targetMode === "fixed" ? `fixed:${settings.targetR}` : "structure",
        buffer: settings.bufferRatio,
        break_by_close: settings.breakByClose,
        require_trend: settings.requireTrend,
        skip_wide: settings.skipWide,
        pro: !!isPro,
        trades: done.closed,
        win_rate: Math.round(done.winRate * 1000) / 1000,
        avg_r: Math.round(done.avgR * 1000) / 1000,
        duration_ms: Date.now() - startedAt,
      });
      setRun({
        result, h1, m5,
        meta: {
          symbol: settings.symbol,
          entryLabel: useM5 ? "H1 structure, M5 entry" : "H1 entry",
          coverageStart: h1[0].time,
          coverageEnd: h1[h1.length - 1].time,
        },
      });
    } catch (err) {
      if (err?.name === "AbortError") return;
      console.error("Auto-backtest failed:", err);
      setError(err?.message || "Something went wrong. Please try again.");
      trackUsage("auto_backtest_error", { symbol: settings.symbol, message: String(err?.message || err).slice(0, 120) });
    } finally {
      setRunning(false);
      setProgress(null);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl mx-auto">
      <div>
        <div className="flex items-center justify-between mb-2">
          <Link to="/backtest" className="inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground">
            <ArrowLeft className="w-3.5 h-3.5" /> Replay Hub
          </Link>
          {isAdmin && <Link to="/admin/usage" className="text-xs font-semibold text-primary hover:underline">Usage stats (admin)</Link>}
        </div>
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center flex-shrink-0">
            <LineChart className="w-5 h-5 text-primary" />
          </div>
          <div>
            <h1 className="text-2xl font-black leading-tight">Auto-Backtest</h1>
            <p className="text-sm text-muted-foreground">Test a structure and zone strategy on every candle, automatically.</p>
          </div>
        </div>
      </div>

      <SettingsPanel settings={settings} onChange={setSettings} isPro={isPro && !planLoading} running={running} onRun={handleRun} />

      {running && progress && (
        <div className="bg-card border border-border/60 rounded-2xl p-4">
          <div className="text-sm font-semibold">{progress.stage}</div>
          <div className="text-xs text-muted-foreground mb-2">{progress.label}</div>
          <div className="h-2 rounded-full bg-muted overflow-hidden">
            <div className="h-full bg-primary transition-all" style={{ width: `${Math.round(((progress.done ?? 0) / Math.max(progress.total ?? 1, 1)) * 100)}%` }} />
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-2xl border border-destructive/30 bg-destructive/10 text-destructive p-4 text-sm" role="alert">{error}</div>
      )}

      {run && summary && (
        <ResultsView run={run} summary={summary} account={account} onAccountChange={(a) => setSettings((s) => ({ ...s, startBalance: a.startBalance, riskPct: a.riskPct }))} />
      )}
    </div>
  );
}
