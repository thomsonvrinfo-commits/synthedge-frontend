import React, { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import TradeList from "./TradeList";
import { fmtMoney, START_BALANCE } from "@/lib/autoBacktest/report";
import { FEATURES, CHECK_TEXT, MIN_GROUP, filterTrades, groupStats } from "@/lib/autoBacktest/setups";

const card = "bg-card border border-border/60 rounded-3xl p-4";

/** The shape of the balance, nothing more. The full chart lives on the Summary tab. */
function Spark({ curve, up }) {
  if (curve.length < 2) return <div className="h-16" />;
  const lo = Math.min(...curve);
  const range = Math.max(...curve) - lo || 1;
  const line = curve.map((v, i) => `${i ? "L" : "M"}${((i / (curve.length - 1)) * 300).toFixed(1)},${(60 - ((v - lo) / range) * 56).toFixed(1)}`).join("");
  return (
    <svg viewBox="0 0 300 64" preserveAspectRatio="none" aria-hidden="true" className={cn("w-full h-16", up ? "text-success" : "text-destructive")}>
      <path d={`${line}L300,64L0,64Z`} fill="currentColor" opacity="0.12" />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

export default function SetupFinder({ trades, traits, filters, onChange, onOpen }) {
  const [listOpen, setListOpen] = useState(false);
  const picked = useMemo(() => filterTrades(trades, traits, filters), [trades, traits, filters]);
  const stats = useMemo(() => groupStats(picked), [picked]);
  const filtering = Object.values(filters).some(Boolean);
  const up = stats.endBalance >= START_BALANCE;
  const pct = (stats.endBalance / START_BALANCE - 1) * 100;

  // Each choice is measured with the OTHER filters applied, so the numbers match what a tap gives.
  const groups = useMemo(
    () => FEATURES.map((f) => {
      const pool = filterTrades(trades, traits, { ...filters, [f.key]: null });
      const options = f.options
        .map(([id, label, short]) => ({ id, label, short, ...groupStats(pool.filter((t) => traits.get(t.id)[f.key] === id)) }))
        .filter((o) => o.n > 0 || filters[f.key] === o.id);
      return { ...f, options };
    }).filter((f) => f.options.length > 1 || filters[f.key]),
    [trades, traits, filters]
  );

  return (
    <div className="space-y-3">
      <section className={cn(card, "space-y-3")} aria-live="polite">
        <div className="flex items-center justify-between gap-2 min-h-[32px]">
          <h2 className="text-xs font-semibold text-muted-foreground">{filtering ? "Your filter" : "All trades"}</h2>
          <span className={cn("rounded-full px-2.5 py-1 text-xs font-bold", stats.check === "good" ? "bg-success/15 text-success" : stats.check === "bad" ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground")}>{CHECK_TEXT[stats.check]}</span>
        </div>
        <div className="flex items-baseline gap-2 flex-wrap">
          <span className="text-4xl font-black tracking-tight">{fmtMoney(stats.endBalance)}</span>
          <span className={cn("text-sm font-bold", up ? "text-success" : "text-destructive")}>{up ? "+" : "−"}{Math.abs(pct).toFixed(1)}%</span>
        </div>
        <Spark curve={stats.curve} up={up} />
        <div className="flex justify-between text-sm">
          <span><b>{stats.winPct}%</b> <span className="text-muted-foreground">won</span></span>
          <span><b>{stats.n}</b> <span className="text-muted-foreground">trades</span></span>
          <span className="text-muted-foreground">from {fmtMoney(START_BALANCE)}</span>
        </div>
      </section>

      <section className={cn(card, "space-y-4")}>
        <div className="flex items-center justify-between min-h-[32px]">
          <h2 className="font-bold">Filter <span className="text-xs font-medium text-muted-foreground">· % won</span></h2>
          {filtering && <button type="button" onClick={() => onChange({})} className="min-h-[44px] -my-2 px-2 text-sm font-semibold text-primary">Reset</button>}
        </div>
        {groups.map((f) => (
          <div key={f.key} role="group" aria-label={f.label} className="space-y-1.5">
            <div className="text-xs font-semibold text-muted-foreground">{f.short}</div>
            <div className="grid grid-flow-col auto-cols-fr gap-2">
              {f.options.map((o) => {
                const on = filters[f.key] === o.id;
                const few = o.n < MIN_GROUP;
                return (
                  <button key={o.id} type="button" aria-pressed={on} onClick={() => onChange({ ...filters, [f.key]: on ? null : o.id })}
                    aria-label={`${o.label}: ${o.winPct}% of ${o.n} trades won, ${few ? "too few to judge" : o.avgR > 0 ? "made money" : "lost money"}`}
                    className={cn("relative overflow-hidden rounded-2xl border-2 px-2 pt-2 pb-3 text-center min-w-0", on ? "border-primary bg-primary/10" : "border-transparent bg-muted", few && !on && "opacity-50")}>
                    <span className="block text-xs font-semibold">{o.short}</span>
                    <span className="block text-xl font-black">{o.winPct}%</span>
                    <span className={cn("absolute inset-x-3 bottom-1 h-1 rounded-full", few ? "bg-border" : o.avgR > 0 ? "bg-success" : "bg-destructive")} />
                  </button>
                );
              })}
            </div>
          </div>
        ))}
        <p className="text-[11px] text-muted-foreground text-center">Green made money, red lost. Past patterns can be luck, not advice.</p>
      </section>

      <section className={card}>
        <button type="button" aria-expanded={listOpen} disabled={!picked.length} onClick={() => setListOpen(!listOpen)} className="w-full min-h-[32px] flex items-center justify-between text-sm font-bold">
          <span>See trades</span>
          <span aria-hidden="true">{listOpen ? "▴" : "▾"}</span>
        </button>
        {listOpen && picked.length > 0 && <div className="pt-2"><TradeList key={JSON.stringify(filters)} trades={picked} onOpen={onOpen} /></div>}
      </section>
    </div>
  );
}
