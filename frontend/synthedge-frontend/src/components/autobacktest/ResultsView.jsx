import React, { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { trackUsage } from "@/api/usage";
import EquityChart from "./EquityChart";
import TradeDetail from "./TradeDetail";
import { fmtTime, fmtDate } from "./CandleChart";

const sgn = (x, d = 2) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(d)}`;
const PAGE = 50;

function Tile({ label, value, tone = undefined }) {
  return (
    <div className="rounded-xl bg-background border border-border/60 p-3">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className={cn("text-xl font-black mt-0.5", tone === "good" && "text-success", tone === "bad" && "text-destructive")}>{value}</div>
    </div>
  );
}

const toneOf = (x) => (x > 0 ? "good" : x < 0 ? "bad" : undefined);

export default function ResultsView({ run, summary, account, onAccountChange }) {
  const [selected, setSelected] = useState(null);
  const [shown, setShown] = useState(PAGE);
  const { result, h1, m5, meta } = run;
  const setups = useMemo(() => new Map(result.setups.map((s) => [s.id, s])), [result]);
  const trades = useMemo(() => [...result.trades].sort((a, b) => a.entryTime - b.entryTime), [result]);
  const s = summary;
  const rel = s.reliability;
  const hasSplit = s.split.firstN >= 10 && s.split.secondN >= 10;
  const relClass = rel.tone === "bad" ? "bg-destructive/10 border-destructive/30 text-destructive" : rel.tone === "warn" ? "bg-warning/10 border-warning/30 text-warning" : "bg-success/10 border-success/30 text-success";

  return (
    <div className="space-y-4">
      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4">
        <div>
          <h2 className="font-bold">Results</h2>
          <p className="text-xs text-muted-foreground">
            {meta.symbol} · {meta.entryLabel} · {fmtDate(meta.coverageStart)} to {fmtDate(meta.coverageEnd)} (UTC)
          </p>
        </div>

        <div className={cn("rounded-xl border px-3 py-2 text-sm font-semibold", relClass)}>
          {rel.label} ({s.closed} trades)
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          <Tile label="Win rate" value={`${(s.winRate * 100).toFixed(0)}%`} />
          <Tile label="Average per trade" value={`${sgn(s.avgR)}R`} tone={toneOf(s.avgR)} />
          <Tile label="Total" value={`${sgn(s.totalR, 1)}R`} tone={toneOf(s.totalR)} />
          <Tile label="Profit factor" value={Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : "–"} tone={s.profitFactor > 1 ? "good" : s.profitFactor < 1 ? "bad" : undefined} />
          <Tile label="Worst drawdown" value={`${s.maxDrawdownR.toFixed(1)}R`} tone="bad" />
          <Tile label="Longest losing run" value={`${s.longestLosingStreak}`} />
        </div>

        {hasSplit && (
          <div className="rounded-xl bg-muted/40 p-3 text-sm space-y-1">
            <div className="font-semibold">Is it consistent?</div>
            <div className="text-muted-foreground">
              First half <span className={cn("font-semibold", s.split.firstAvgR >= 0 ? "text-success" : "text-destructive")}>{sgn(s.split.firstAvgR)}R</span> per trade
              {" · "}
              second half <span className={cn("font-semibold", s.split.secondAvgR >= 0 ? "text-success" : "text-destructive")}>{sgn(s.split.secondAvgR)}R</span> per trade
            </div>
            <div className="text-[11px] text-muted-foreground">If the two halves disagree, the result may be luck or a market mood, not a lasting edge.</div>
          </div>
        )}

        <div>
          <div className="text-xs font-semibold text-muted-foreground mb-1">Running total (R)</div>
          <EquityChart equityR={s.equityR} />
        </div>
      </div>

      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-3">
        <h2 className="font-bold">If you risked a fixed % per trade</h2>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs font-semibold text-muted-foreground">
            Starting balance
            <input type="number" min="1" value={account.startBalance} onChange={(e) => onAccountChange({ ...account, startBalance: Number(e.target.value) || 0 })}
              className="mt-1 w-full h-10 bg-background border border-border rounded-lg px-3 text-sm font-mono text-foreground focus:outline-none focus:border-primary/40" />
          </label>
          <label className="text-xs font-semibold text-muted-foreground">
            Risk per trade (%)
            <input type="number" min="0.1" max="50" step="0.1" value={account.riskPct} onChange={(e) => onAccountChange({ ...account, riskPct: Number(e.target.value) || 0 })}
              className="mt-1 w-full h-10 bg-background border border-border rounded-lg px-3 text-sm font-mono text-foreground focus:outline-none focus:border-primary/40" />
          </label>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <Tile label="Ending balance" value={s.account.endBalance.toFixed(2)} tone={toneOf(s.account.returnPct)} />
          <Tile label="Return" value={`${sgn(s.account.returnPct, 1)}%`} tone={toneOf(s.account.returnPct)} />
          <Tile label="Worst drop" value={`${s.account.maxDrawdownPct.toFixed(0)}%`} tone="bad" />
        </div>
        <p className="text-[11px] text-muted-foreground">Compounded, results only. Real trading adds slippage, changing spreads and emotions.</p>
      </div>

      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-3">
        <h2 className="font-bold">Trades <span className="text-sm font-normal text-muted-foreground">({trades.length}) · tap one to see it on the chart</span></h2>
        <div className="divide-y divide-border/60">
          {trades.slice(0, shown).map((t) => (
            <button key={t.id} onClick={() => { trackUsage("auto_backtest_trade_opened"); setSelected(t); }} className="w-full flex items-center justify-between min-h-[44px] py-2 text-left text-sm hover:bg-accent/50 rounded-lg px-1">
              <span className="flex items-center gap-2">
                <span className={cn("font-bold w-10", t.direction === "buy" ? "text-success" : "text-destructive")}>{t.direction === "buy" ? "BUY" : "SELL"}</span>
                <span className="text-muted-foreground">{fmtTime(t.entryTime)}</span>
              </span>
              <span className={cn("font-bold", t.result === "win" ? "text-success" : t.result === "loss" ? "text-destructive" : "text-muted-foreground")}>
                {t.r === null ? "open" : `${sgn(t.r, 1)}R`}
              </span>
            </button>
          ))}
        </div>
        {shown < trades.length && (
          <button onClick={() => setShown(shown + PAGE)} className="w-full h-11 rounded-xl bg-muted text-sm font-semibold hover:bg-accent transition-colors">
            Show more ({trades.length - shown} left)
          </button>
        )}
      </div>

      <p className="text-[11px] text-muted-foreground px-1">
        A backtest shows how these rules would have traded on past data. It does not predict future results, and it is not financial advice. Check any rule on a different market and period before you trust it.
      </p>

      {selected && <TradeDetail trade={selected} setup={setups.get(selected.setupId)} h1={h1} m5={m5} onClose={() => setSelected(null)} />}
    </div>
  );
}
