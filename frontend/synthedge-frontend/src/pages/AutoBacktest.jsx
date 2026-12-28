import React, { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { useSubscription } from "@/hooks/useSubscription";
import { trackUsage } from "@/api/usage";
import SettingsPanel from "@/components/autobacktest/SettingsPanel";
import ResultsView from "@/components/autobacktest/ResultsView";
import LockedView from "@/components/autobacktest/LockedView";
import { loadCandles, trimTo } from "@/lib/autoBacktest/loadCandles";
import { fetchMarketRange } from "@/lib/historicalCandles";
import { runAutoBacktest } from "@/lib/autoBacktest/runner";
import { buildReport, fmtMonth, fmtDay } from "@/lib/autoBacktest/report";
import { describeTrades } from "@/lib/autoBacktest/setups";
import { defaultSpreadFor, AUTO_BACKTEST_SYMBOLS } from "@/lib/autoBacktest/symbols";
import { PRESETS, presetRange, resolvePeriod, toDateInput, HISTORY_START } from "@/lib/autoBacktest/dates";

const STORAGE_KEY = "synthedge.autobacktest.settings.v2";
const DAY = 86400;
const MIN_H1_CANDLES = 150;

function defaults() {
  return {
    symbol: "Volatility 50",
    ...presetRange(PRESETS[1]),
    targetMode: "fixed",
    targetR: 3,
    swingLen: 3,
    bufferRatio: 0.1,
    breakByClose: true,
    requireTrend: false,
    skipWide: false,
    entryTf: "h1",
  };
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const saved = { ...defaults(), ...JSON.parse(raw) };
      if (!AUTO_BACKTEST_SYMBOLS.includes(saved.symbol)) saved.symbol = "Volatility 50";
      return saved;
    }
  } catch { /* storage unavailable */ }
  return defaults();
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

const targetLabel = (s) => (s.targetMode === "fixed" ? `aiming for ${s.targetR}×` : "take profit at recent high / low");

function settingsList(s, spread) {
  const yes = (v) => (v ? "Yes" : "No");
  return [
    ["Take profit", s.targetMode === "fixed" ? `${s.targetR}× the risk` : "Recent high / low"],
    ["Size of turning points", `${s.swingLen} candles each side`],
    ["Extra room around zone", `${Math.round(s.bufferRatio * 100)}%`],
    ["Candle must close past level", yes(s.breakByClose)],
    ["Only trade with the trend", yes(s.requireTrend)],
    ["Skip very large zones", yes(s.skipWide)],
    ["5-minute entry", yes(s.entryTf === "m5")],
    ["Spread", spread > 0 ? String(spread) : "Not included"],
  ];
}

export default function AutoBacktest() {
  const { hasFullAccess, subscriptionStatus, isAdmin, isError: planFailed, refetch } = useSubscription();
  const [settings, setSettings] = useState(loadSettings);
  const [marketRange, setMarketRange] = useState(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState(null);
  const [run, setRun] = useState(null);
  // Results live behind ?view=results so the phone's back button returns to the settings.
  const [params, setParams] = useSearchParams();
  const abortRef = useRef(null);
  const topRef = useRef(null);
  const showResults = params.get("view") === "results" && !!run;

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
  }, [settings]);
  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => { topRef.current?.scrollIntoView?.({ block: "start" }); }, [showResults]);
  useEffect(() => {
    let live = true;
    setMarketRange(null);
    if (hasFullAccess) fetchMarketRange(settings.symbol).then((r) => { if (live) setMarketRange(r); });
    return () => { live = false; };
  }, [settings.symbol, hasFullAccess]);

  const report = useMemo(() => (run ? { ...buildReport(run.result, run.meta), traits: describeTrades(run) } : null), [run]);

  const cancel = () => abortRef.current?.abort();

  const handleRun = async () => {
    const useM5 = settings.entryTf === "m5";
    const firstDate = marketRange ? toDateInput(marketRange.from) : HISTORY_START;
    const period = resolvePeriod(settings, { useM5, firstDate });
    if (period.error) { setError(period.error); return; }

    cancel();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setError(null);
    setRun(null);
    setRunning(true);
    setProgress({ stage: "Loading candles", done: 0, total: 1, label: "" });
    const startedAt = Date.now();
    const used = { ...settings };
    try {
      const base = { indexName: used.symbol, fromEpoch: period.from, toEpoch: period.to, signal: ctl.signal };
      const h1Load = await loadCandles({ ...base, granularity: 3600, onProgress: (p) => setProgress({ ...p, stage: "Loading candles" }) });
      let h1 = h1Load.candles;
      let m5 = null;
      let missing = h1Load.missingMonths;

      if (useM5) {
        const m5Load = await loadCandles({ ...base, granularity: 300, onProgress: (p) => setProgress({ ...p, stage: "Loading 5-minute candles" }) });
        const end = Math.min(h1.at(-1)?.time ?? 0, m5Load.candles.at(-1)?.time ?? 0);
        h1 = trimTo(h1, end);
        m5 = trimTo(m5Load.candles, end);
        missing = [...new Set([...missing, ...m5Load.missingMonths])].sort((a, b) => a - b);
        if (!m5.length) throw new Error("No 5-minute candles were found for these dates.");
      }
      if (h1.length < MIN_H1_CANDLES) {
        throw new Error("Not enough price history for these dates. Choose a longer period or another market.");
      }

      const spread = useM5 ? defaultSpreadFor(used.symbol) : 0;
      setProgress({ stage: "Testing your strategy", label: "Checking every candle…", done: 1, total: 1 });
      const result = await runAutoBacktest({ h1, m5, config: toConfig(used), spread });
      if (ctl.signal.aborted) return;

      const coverageStart = h1[0].time;
      const coverageEnd = h1.at(-1).time;
      const warnings = [];
      if (coverageStart - period.from > 4 * DAY) warnings.push(`History for these dates only starts on ${fmtDay(coverageStart)}.`);
      if (period.to - coverageEnd > 4 * DAY) warnings.push(`History for these dates stops on ${fmtDay(coverageEnd)}.`);
      if (missing.length) {
        const names = missing.slice(0, 4).map(fmtMonth).join(", ");
        warnings.push(`No data for ${names}${missing.length > 4 ? ` and ${missing.length - 4} more months` : ""}. Those months were not tested.`);
      }

      const nextRun = {
        result, h1, m5,
        meta: {
          symbol: used.symbol,
          entryLabel: useM5 ? "1-hour zones, 5-minute entry" : "1-hour chart",
          targetLabel: targetLabel(used),
          fixedTarget: used.targetMode === "fixed",
          settingsList: settingsList(used, spread),
          spreadIncluded: spread > 0,
          coverageStart,
          coverageEnd,
          warnings,
        },
      };
      const done = buildReport(result, nextRun.meta);
      trackUsage("auto_backtest_run", {
        symbol: used.symbol,
        months: Math.round((period.to - period.from) / (30 * DAY)),
        entry_tf: useM5 ? "m5" : "h1",
        swing_len: used.swingLen,
        target: used.targetMode === "fixed" ? `fixed:${used.targetR}` : "structure",
        buffer: used.bufferRatio,
        break_by_close: used.breakByClose,
        require_trend: used.requireTrend,
        skip_wide: used.skipWide,
        pro: true,
        trades: done.closed,
        win_rate: Math.round(done.summary.winRate * 1000) / 1000,
        avg_r: Math.round(done.summary.avgR * 1000) / 1000,
        duration_ms: Date.now() - startedAt,
      });
      setRun(nextRun);
      setParams({ view: "results" });
    } catch (err) {
      if (err?.name === "AbortError") return;
      console.error("Auto-backtest failed:", err);
      setError(err?.message || "Something went wrong. Please try again.");
      trackUsage("auto_backtest_error", { symbol: used.symbol, message: String(err?.message || err).slice(0, 120) });
    } finally {
      if (abortRef.current === ctl) {
        setRunning(false);
        setProgress(null);
      }
    }
  };

  // Premium and trial only. Wait for the plan before deciding, so paying users never see the lock flash.
  if (!hasFullAccess) {
    if (planFailed) {
      return (
        <div className="max-w-md mx-auto text-center py-16 space-y-3">
          <p className="text-sm text-muted-foreground">We could not check your plan.</p>
          <button type="button" onClick={() => refetch()} className="h-12 px-6 rounded-xl bg-primary text-primary-foreground font-semibold">Try again</button>
        </div>
      );
    }
    if (subscriptionStatus === undefined) {
      return <div className="flex justify-center py-20"><div role="status" aria-label="Loading" className="w-8 h-8 border-4 border-primary/20 border-t-primary rounded-full animate-spin" /></div>;
    }
    return <LockedView />;
  }

  return (
    <div ref={topRef} className="space-y-3 max-w-xl mx-auto">
      <div className="flex items-center justify-between min-h-[44px]">
        {showResults ? (
          <button type="button" onClick={() => setParams({})} className="inline-flex items-center gap-1 min-h-[44px] text-sm font-semibold text-primary">
            <ArrowLeft className="w-4 h-4" /> Change settings
          </button>
        ) : (
          <Link to="/backtest" className="inline-flex items-center gap-1 min-h-[44px] text-sm font-semibold text-muted-foreground">
            <ArrowLeft className="w-4 h-4" /> Replay Hub
          </Link>
        )}
        {isAdmin && <Link to="/admin/usage" className="text-xs font-semibold text-primary">Usage stats (admin)</Link>}
      </div>

      {showResults ? (
        <ResultsView run={run} report={report} />
      ) : (
        <>
          <div>
            <h1 className="text-3xl font-black">Auto-Backtest</h1>
            <p className="text-sm text-muted-foreground">See how the zone strategy would have done in the past.</p>
          </div>
          {error && <div className="rounded-2xl border border-destructive/30 bg-destructive/10 text-destructive p-4 text-sm" role="alert">{error}</div>}
          <SettingsPanel settings={settings} onChange={(s) => { setError(null); setSettings(s); }} marketRange={marketRange} running={running} onRun={handleRun} />
          {running && progress && (
            <div className="sticky bottom-2 bg-card border border-border rounded-2xl p-4 shadow-lg" role="status">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold">{progress.stage}</div>
                  <div className="text-xs text-muted-foreground">{progress.label}</div>
                </div>
                <button type="button" onClick={cancel} className="min-h-[44px] px-3 text-sm font-semibold text-primary">Cancel</button>
              </div>
              <div className="h-2 mt-1 rounded-full bg-muted overflow-hidden">
                <div className="h-full bg-primary transition-all" style={{ width: `${Math.round(((progress.done ?? 0) / Math.max(progress.total ?? 1, 1)) * 100)}%` }} />
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
