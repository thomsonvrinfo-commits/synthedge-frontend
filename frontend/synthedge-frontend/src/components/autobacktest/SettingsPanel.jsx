import React from "react";
import { Link } from "react-router-dom";
import { Crown } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { trackUsage } from "@/api/usage";
import { cn } from "@/lib/utils";
import { AUTO_BACKTEST_SYMBOLS, defaultSpreadFor } from "@/lib/autoBacktest/symbols";

const inputCls = "w-full h-10 bg-background border border-border rounded-lg px-3 text-sm text-foreground focus:outline-none focus:border-primary/40";
const labelCls = "text-xs font-semibold text-muted-foreground mb-1.5 block";

function Chips({ options, value, onChange, disabled = false, onLocked = undefined }) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((o) => (
        <button
          key={o.value} type="button" disabled={disabled || o.disabled} onClick={() => (o.locked ? onLocked?.(o.value) : onChange(o.value))}
          className={cn(
            "h-10 px-3 rounded-lg border text-sm font-semibold transition-colors disabled:opacity-40",
            o.locked && "opacity-60",
            value === o.value ? "bg-primary text-primary-foreground border-primary" : "bg-background border-border text-muted-foreground hover:text-foreground"
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Row({ title, hint, children }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1">
      <div className="min-w-0">
        <div className="text-sm font-medium">{title}</div>
        {hint && <div className="text-[11px] text-muted-foreground">{hint}</div>}
      </div>
      <div className="flex-shrink-0">{children}</div>
    </div>
  );
}

function Stepper({ value, min, max, onChange, label }) {
  const btn = "w-11 h-11 rounded-lg bg-muted text-lg font-semibold hover:bg-accent disabled:opacity-40";
  return (
    <div className="flex items-center gap-1">
      <button type="button" aria-label={`Decrease ${label}`} className={btn} disabled={value <= min} onClick={() => onChange(value - 1)}>−</button>
      <span className="w-8 text-center font-bold">{value}</span>
      <button type="button" aria-label={`Increase ${label}`} className={btn} disabled={value >= max} onClick={() => onChange(value + 1)}>+</button>
    </div>
  );
}

export default function SettingsPanel({ settings, onChange, isPro, running, onRun }) {
  const set = (patch) => onChange({ ...settings, ...patch });
  const [lockedNote, setLockedNote] = React.useState(false);
  const handleLocked = (feature) => {
    trackUsage("auto_backtest_locked_click", { feature });
    setLockedNote(true);
  };
  const m5 = settings.entryTf === "m5";
  const months = isPro ? [1, 3, 6, 12] : [];
  const periodOptions = months.map((m) => ({ value: m, label: m === 12 ? "12 mo" : `${m} mo`, disabled: m5 && m > 6 }));

  return (
    <div className="space-y-4">
      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4">
        <h2 className="font-bold">Market</h2>
        <div>
          <label className={labelCls} htmlFor="ab-symbol">Symbol</label>
          <select id="ab-symbol" className={inputCls} value={settings.symbol} onChange={(e) => set({ symbol: e.target.value, spread: String(defaultSpreadFor(e.target.value)) })}>
            {AUTO_BACKTEST_SYMBOLS.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div>
          <span className={labelCls}>Period</span>
          {isPro ? (
            <Chips options={periodOptions} value={settings.months} onChange={(v) => set({ months: v })} />
          ) : (
            <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/50 px-3 py-2 text-sm">
              <span>Latest ~6 weeks (free plan)</span>
              <Link to="/pricing" onClick={() => trackUsage("auto_backtest_locked_click", { feature: "period" })} className="flex items-center gap-1 text-warning text-xs font-semibold"><Crown className="w-3.5 h-3.5" /> Longer history</Link>
            </div>
          )}
        </div>
        <div>
          <span className={labelCls}>Timeframe</span>
          <div className="rounded-lg bg-muted/50 px-3 py-2 text-sm">H1 (zones and breaks of structure)</div>
        </div>
      </div>

      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-3">
        <h2 className="font-bold">Your rules</h2>
        <Row title="Swing size" hint="Candles each side to confirm a swing high or low">
          <Stepper value={settings.swingLen} min={2} max={8} label="swing size" onChange={(v) => set({ swingLen: v })} />
        </Row>
        <div className="pt-1">
          <span className={labelCls}>Take profit</span>
          <Chips value={settings.targetMode} onChange={(v) => set({ targetMode: v })} options={[{ value: "fixed", label: "Fixed reward" }, { value: "structure", label: "Previous high / low" }]} />
          {settings.targetMode === "fixed" && (
            <div className="mt-2">
              <Chips value={settings.targetR} onChange={(v) => set({ targetR: v })} options={[2, 3, 4, 5].map((r) => ({ value: r, label: `1:${r}` }))} />
            </div>
          )}
        </div>
        <div>
          <label className={labelCls} htmlFor="ab-buffer">Entry and stop-loss buffer</label>
          <select id="ab-buffer" className={inputCls} value={settings.bufferRatio} onChange={(e) => set({ bufferRatio: Number(e.target.value) })}>
            {[0, 0.05, 0.1, 0.2, 0.3].map((b) => <option key={b} value={b}>{Math.round(b * 100)}% of the zone candle</option>)}
          </select>
        </div>
        <Row title="A break needs a candle close" hint="Off: a wick through the level is enough">
          <Switch checked={settings.breakByClose} onCheckedChange={(v) => set({ breakByClose: v })} />
        </Row>
        <Row title="Only trade with the trend" hint="A buy needs a higher low behind it, a sell a lower high">
          <Switch checked={settings.requireTrend} onCheckedChange={(v) => set({ requireTrend: v })} />
        </Row>
        <Row title="Skip very wide zones" hint="Ignore zones bigger than about 1.8 ATR">
          <Switch checked={settings.skipWide} onCheckedChange={(v) => set({ skipWide: v })} />
        </Row>
      </div>

      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-3">
        <h2 className="font-bold">Entry</h2>
        <div>
          <Chips
            value={settings.entryTf} onChange={(v) => set({ entryTf: v, months: v === "m5" && settings.months > 6 ? 6 : settings.months })}
            options={[{ value: "h1", label: "H1 entry" }, { value: "m5", label: "M5 entry (Pro)", locked: !isPro }]}
            onLocked={() => handleLocked("m5_entry")}
          />
          {lockedNote && !isPro && (
            <p className="text-xs text-warning mt-1.5">
              M5 entry is a Pro feature. <Link to="/pricing" className="underline font-semibold">See plans</Link>
            </p>
          )}
          <p className="text-[11px] text-muted-foreground mt-1.5">
            M5 entry finds the zone on H1, then enters on the M5 candle at the bottom of the impulse. Tighter stops, more reward per trade, more losing streaks. Limited to 6 months.
          </p>
        </div>
        <div>
          <label className={labelCls} htmlFor="ab-spread">Typical spread (price units)</label>
          <input id="ab-spread" type="number" min="0" step="any" className={cn(inputCls, "font-mono")} value={settings.spread} onChange={(e) => set({ spread: e.target.value })} />
          <p className="text-[11px] text-muted-foreground mt-1">Used for M5 entries, where tight stops make spread matter. Check your broker.</p>
        </div>
      </div>

      <button
        type="button" onClick={onRun} disabled={running}
        className="w-full h-12 rounded-xl bg-primary text-primary-foreground font-bold text-sm hover:bg-primary/90 transition-colors disabled:opacity-60"
      >
        {running ? "Running…" : "Run backtest"}
      </button>
    </div>
  );
}
