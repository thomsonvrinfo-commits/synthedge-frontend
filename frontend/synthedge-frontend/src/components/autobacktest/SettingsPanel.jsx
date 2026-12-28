import React, { useState } from "react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { MARKET_NUMBERS, marketName, parseMarket } from "@/lib/autoBacktest/symbols";
import { PRESETS, presetRange, toDateInput, HISTORY_START } from "@/lib/autoBacktest/dates";
import { fmtDay } from "@/lib/autoBacktest/report";

const card = "bg-card border border-border/60 rounded-2xl p-4 space-y-3";
const inputCls = "w-full min-w-0 h-11 bg-background border border-border rounded-xl px-2.5 text-sm text-foreground focus:outline-none focus:border-primary";
const choice = (on) =>
  cn("h-12 rounded-xl border text-base font-bold transition-colors", on ? "bg-primary text-primary-foreground border-primary" : "bg-background border-border text-foreground hover:border-primary/50");

function Toggle({ title, checked, onChange }) {
  return (
    <label className="flex items-center justify-between gap-3 min-h-[52px] text-sm">
      <span>{title}</span>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
    </label>
  );
}

export default function SettingsPanel({ settings, onChange, marketRange = null, running, onRun }) {
  const set = (patch) => onChange({ ...settings, ...patch });
  const [more, setMore] = useState(false);
  const { number, oneSecond } = parseMarket(settings.symbol);
  const firstDate = marketRange ? toDateInput(marketRange.from) : HISTORY_START;
  const today = toDateInput(Date.now() / 1000);
  const structure = settings.targetMode === "structure";

  return (
    <div className="space-y-3">
      <section className={card}>
        <h2 className="font-bold">1. Choose a market</h2>
        <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1">
          {[[false, "Standard"], [true, "1-second (1s)"]].map(([value, label]) => (
            <button key={label} type="button" aria-pressed={oneSecond === value} onClick={() => set({ symbol: marketName(number, value) })}
              className={cn("h-11 rounded-lg text-sm font-semibold", oneSecond === value ? "bg-card shadow-sm text-foreground" : "text-muted-foreground")}>
              {label}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-3 gap-2">
          {MARKET_NUMBERS.map((n) => (
            <button key={n} type="button" aria-pressed={number === n} aria-label={marketName(n, oneSecond)} onClick={() => set({ symbol: marketName(n, oneSecond) })} className={choice(number === n)}>
              V{n}
            </button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">Selected: {settings.symbol}</p>
      </section>

      <section className={card}>
        <h2 className="font-bold">2. Choose your dates</h2>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs font-semibold text-muted-foreground min-w-0">
            From
            <input type="date" min={firstDate} max={today} value={settings.from} onChange={(e) => set({ from: e.target.value })} className={cn(inputCls, "mt-1")} />
          </label>
          <label className="text-xs font-semibold text-muted-foreground min-w-0">
            To
            <input type="date" min={firstDate} max={today} value={settings.to} onChange={(e) => set({ to: e.target.value })} className={cn(inputCls, "mt-1")} />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <button key={p.id} type="button" onClick={() => set(presetRange(p, Date.now() / 1000, firstDate))}
              className="min-h-[44px] px-3.5 rounded-full border border-border bg-background text-xs font-semibold hover:border-primary/50">
              {p.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          {marketRange ? `History for ${settings.symbol} starts ${fmtDay(marketRange.from)}.` : "History goes back to 2015 for most markets."} Longer periods take longer to load.
        </p>
      </section>

      <section className={card}>
        <h2 className="font-bold">3. How big a win to aim for?</h2>
        <div className="grid grid-cols-4 gap-2">
          {[2, 3, 4, 5].map((r) => (
            <button key={r} type="button" aria-pressed={!structure && settings.targetR === r} onClick={() => set({ targetMode: "fixed", targetR: r })} className={choice(!structure && settings.targetR === r)}>
              {r}×
            </button>
          ))}
        </div>
        <button type="button" aria-pressed={structure} onClick={() => set({ targetMode: "structure" })} className={cn(choice(structure), "w-full text-sm")}>
          Recent high / low
        </button>
        <p className="text-xs text-muted-foreground">
          {structure ? "Buys take profit at the recent high, sells at the recent low. The size of each win varies." : `If you risk $10, a win makes $${settings.targetR * 10}.`}
        </p>
      </section>

      <button type="button" aria-expanded={more} onClick={() => setMore(!more)} className="w-full min-h-[52px] rounded-2xl bg-card border border-border/60 px-4 flex items-center justify-between text-sm font-semibold">
        <span>More settings (optional)</span>
        <span aria-hidden="true">{more ? "−" : "+"}</span>
      </button>

      {more && (
        <section className="bg-card border border-border/60 rounded-2xl px-4 py-2 divide-y divide-border/60">
          <Toggle title="Only trade in the direction of the trend" checked={settings.requireTrend} onChange={(v) => set({ requireTrend: v })} />
          <Toggle title="A candle must close past the level" checked={settings.breakByClose} onChange={(v) => set({ breakByClose: v })} />
          <Toggle title="Skip very large zones" checked={settings.skipWide} onChange={(v) => set({ skipWide: v })} />
          <Toggle title="More precise entry (5-minute chart, up to 6 months)" checked={settings.entryTf === "m5"} onChange={(v) => set({ entryTf: v ? "m5" : "h1" })} />
          <label className="flex items-center justify-between gap-3 min-h-[56px] text-sm">
            <span>Size of turning points<span className="block text-xs text-muted-foreground">Candles on each side</span></span>
            <select value={settings.swingLen} onChange={(e) => set({ swingLen: Number(e.target.value) })} className={cn(inputCls, "w-24")}>
              {[2, 3, 4, 5, 6, 7, 8].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label className="flex items-center justify-between gap-3 min-h-[56px] text-sm">
            <span>Extra room around the zone<span className="block text-xs text-muted-foreground">For entry and stop loss</span></span>
            <select value={settings.bufferRatio} onChange={(e) => set({ bufferRatio: Number(e.target.value) })} className={cn(inputCls, "w-24")}>
              {[0, 0.05, 0.1, 0.2, 0.3].map((b) => <option key={b} value={b}>{Math.round(b * 100)}%</option>)}
            </select>
          </label>
        </section>
      )}

      <button type="button" onClick={onRun} disabled={running} className="w-full h-14 rounded-2xl bg-primary text-primary-foreground font-bold text-base hover:bg-primary/90 disabled:opacity-60">
        {running ? "Running…" : "Run test"}
      </button>
    </div>
  );
}
