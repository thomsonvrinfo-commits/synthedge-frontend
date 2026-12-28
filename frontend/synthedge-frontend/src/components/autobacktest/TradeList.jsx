import React, { useState } from "react";
import { cn } from "@/lib/utils";
import { trackUsage } from "@/api/usage";
import { fmtDay, resultText } from "@/lib/autoBacktest/report";

const PAGE = 20;

export default function TradeList({ trades, onOpen }) {
  const [shown, setShown] = useState(PAGE);
  return (
    <>
      <div className="divide-y divide-border/60">
        {trades.slice(0, shown).map((t) => (
          <button key={t.id} type="button" onClick={() => { trackUsage("auto_backtest_trade_opened"); onOpen(t); }}
            className="w-full flex items-center justify-between gap-2 min-h-[52px] text-left text-sm">
            <span><b>{t.direction === "buy" ? "Buy" : "Sell"}</b> · {fmtDay(t.entryTime)}</span>
            <span className={cn("font-bold", t.result === "win" ? "text-success" : t.result === "loss" ? "text-destructive" : "text-muted-foreground")}>{resultText(t)} ›</span>
          </button>
        ))}
      </div>
      {shown < trades.length && (
        <button type="button" onClick={() => setShown(shown + PAGE * 2)} className="w-full h-12 mt-2 rounded-xl bg-muted text-sm font-semibold">
          Show more ({trades.length - shown} left)
        </button>
      )}
    </>
  );
}
