import React, { useState } from "react";
import { cn } from "@/lib/utils";
import { trackUsage } from "@/api/usage";
import BalanceChart from "./BalanceChart";
import PeriodBars from "./PeriodBars";
import TradeDetail from "./TradeDetail";
import TradeList from "./TradeList";
import SetupFinder from "./SetupFinder";
import { fmtDay, fmtMoney, fmtTimes } from "@/lib/autoBacktest/report";
import { downloadCsv, downloadPdf } from "@/lib/autoBacktest/exportReport";

const card = "bg-card border border-border/60 rounded-3xl p-4";

function Stat({ label, value, sub, tone = undefined, children = null }) {
  return (
    <div className="bg-card border border-border/60 rounded-2xl p-3.5 min-w-0 space-y-1">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("text-2xl font-black break-words", tone)}>{value}</div>
      {children}
      <div className="text-xs text-muted-foreground">{sub}</div>
    </div>
  );
}

export default function ResultsView({ run, report }) {
  const [selected, setSelected] = useState(null);
  const [point, setPoint] = useState(null);
  const [tab, setTab] = useState("summary");
  const [filters, setFilters] = useState({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const { result, h1, m5, meta } = run;
  const { trades, curve } = report;

  const balance = point === null ? report.endBalance : curve[point].balance;
  const pct = (balance / report.startBalance - 1) * 100;

  const save = async (kind) => {
    setSaveError(null);
    setSaving(true);
    try {
      if (kind === "pdf") await downloadPdf(report);
      else downloadCsv(report);
      trackUsage("auto_backtest_export", { kind });
    } catch (err) {
      console.error("Export failed:", err);
      setSaveError("The download did not work. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3 tabular-nums">
      <div>
        <h1 className="text-2xl font-black">{meta.symbol}</h1>
        <p className="text-xs text-muted-foreground">
          {fmtDay(meta.coverageStart)} to {fmtDay(meta.coverageEnd)} · {meta.targetLabel}
        </p>
      </div>

      {meta.warnings.map((w) => (
        <div key={w} role="status" className="rounded-2xl border border-warning/30 bg-warning/10 text-warning p-3 text-sm">{w}</div>
      ))}

      {report.closed > 0 && (
        <div className="grid grid-cols-2 gap-1 rounded-2xl bg-muted p-1">
          {[["summary", "Summary"], ["setups", "Best setups"]].map(([id, label]) => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => { setTab(id); if (id === "setups") trackUsage("auto_backtest_setups_opened"); }}
              className={cn("h-11 rounded-xl text-sm font-bold", tab === id ? "bg-card shadow" : "text-muted-foreground")}>
              {label}
            </button>
          ))}
        </div>
      )}

      {tab === "setups" ? (
        <SetupFinder trades={trades} traits={report.traits} filters={filters} onChange={setFilters} onOpen={setSelected} />
      ) : (
        <>
      <section className={cn(card, "space-y-3")}>
        <p className={cn("text-base font-bold", report.endBalance > report.startBalance ? "text-success" : report.endBalance < report.startBalance ? "text-destructive" : "")}>{report.verdict}</p>
        <div>
          <p className="text-xs font-semibold text-muted-foreground">
            {point === null ? `${fmtMoney(report.startBalance)} would have become` : point === 0 ? "Starting balance" : `Balance on ${fmtDay(curve[point].time)}`}
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-1">
            <span className="text-4xl font-black tracking-tight">{fmtMoney(balance)}</span>
            <span className={cn("rounded-full px-2.5 py-1 text-xs font-bold", pct >= 0 ? "bg-success/15 text-success" : "bg-destructive/15 text-destructive")}>
              {pct >= 0 ? "+" : "−"}{Math.abs(pct).toFixed(1)}%
            </span>
          </div>
        </div>
        {report.closed > 0 && <BalanceChart curve={curve} from={meta.coverageStart} to={meta.coverageEnd} selected={point} onSelect={setPoint} />}
        <p className="text-xs text-muted-foreground text-center">{report.closed > 0 ? "Slide your finger on the chart · " : ""}risking 1% per trade</p>
      </section>

      {report.closed > 0 && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Trades won" value={`${report.winPct}%`} sub={`${report.wins} of ${report.closed}`}>
              <div className="h-1.5 rounded-full bg-muted"><div className="h-1.5 rounded-full bg-primary" style={{ width: `${report.winPct}%` }} /></div>
            </Stat>
            <Stat label="A win is worth" value={report.wins ? `${fmtTimes(report.avgWin)} losses` : "–"} sub={meta.fixedTarget ? "Each win against each loss" : "On average. Wins vary in size"} />
            <Stat label="Biggest fall" value={`−${Math.round(report.biggestFallPct)}%`} tone="text-destructive" sub="From a high point" />
            <Stat label="Losses in a row" value={report.lossRun} sub="The longest run to sit through" />
          </div>

          <section className={cn(card, "space-y-1.5 text-sm text-muted-foreground")}>
            {report.notes.map((n) => <p key={n}>{n}</p>)}
          </section>

          <section className={cn(card, "space-y-2")}>
            <PeriodBars periods={report.periods} />
          </section>
        </>
      )}

      {trades.length > 0 && (
        <section className={card}>
          <h2 className="font-bold mb-1">Your trades</h2>
          {report.open > 0 && <p className="text-xs text-muted-foreground">{report.closed} finished, {report.open} still open</p>}
          <TradeList trades={trades} onOpen={setSelected} />
        </section>
      )}

      {trades.length > 0 && (
        <section className={cn(card, "space-y-2.5")}>
          <h2 className="font-bold">Save your results</h2>
          <button type="button" disabled={saving} onClick={() => save("pdf")} className="w-full h-[52px] rounded-2xl bg-primary text-primary-foreground text-sm font-bold disabled:opacity-60">
            {saving ? "Preparing…" : "Download PDF report"}
          </button>
          <button type="button" disabled={saving} onClick={() => save("csv")} className="w-full h-[52px] rounded-2xl border border-border bg-background text-sm font-bold disabled:opacity-60">
            Download trades for Excel
          </button>
          {saveError && <p role="alert" className="text-xs text-destructive">{saveError}</p>}
          <p className="text-xs text-muted-foreground">The PDF is for reading and sharing. The Excel file (CSV) lists every trade.</p>
        </section>
      )}

        <p className="text-xs text-muted-foreground px-1">
          Past results on historical data are not a promise or financial advice. Real trading also has slippage{meta.spreadIncluded ? " and changing spreads" : " and spread, which are not included here"}.
        </p>
        </>
      )}


      {selected && <TradeDetail trade={selected} traits={report.traits.get(selected.id)} setup={result.setups.find((s) => s.id === selected.setupId)} h1={h1} m5={m5} onClose={() => setSelected(null)} />}
    </div>
  );
}
