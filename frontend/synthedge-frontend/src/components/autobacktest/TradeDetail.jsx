import React, { useMemo } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import CandleChart, { CHART_COLORS } from "./CandleChart";
import { buildTradeView } from "@/lib/autoBacktest/tradeView";
import { FEATURES, featureText, fmtPerTrade } from "@/lib/autoBacktest/setups";
import { fmtPrice, fmtDayTime, resultText } from "@/lib/autoBacktest/report";

export default function TradeDetail({ trade, setup, h1, m5, onClose, traits = undefined }) {
  const view = useMemo(() => (trade && setup ? buildTradeView(trade, setup, h1, m5) : null), [trade, setup, h1, m5]);
  if (!view) return null;
  const { main, zoom, direction } = view;
  const win = view.result === "win";
  const exitColor = win ? CHART_COLORS.up : CHART_COLORS.down;

  const mainLines = [
    { price: view.tp, label: "Target", color: CHART_COLORS.up },
    { price: view.entry, label: "Entry", color: CHART_COLORS.ink, dashed: true },
    { price: view.sl, label: "Stop loss", color: CHART_COLORS.down },
  ];
  const mainMarkers = [{ i: main.entryIndex, price: view.entry, color: CHART_COLORS.ink }];
  if (main.exitIndex !== null) mainMarkers.push({ i: main.exitIndex, price: win ? view.tp : view.sl, color: exitColor, r: 6 });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-2xl w-[calc(100vw-1rem)] max-h-[92vh] overflow-y-auto p-4 rounded-2xl">
        <DialogHeader>
          {/* pr-10 keeps the result clear of the close button */}
          <DialogTitle className="flex items-center gap-2 pr-10 text-left">
            <span>{direction === "buy" ? "Buy" : "Sell"} trade</span>
            <span className={`ml-auto rounded-full px-3 py-1 text-sm font-bold ${view.result === "win" ? "bg-success/15 text-success" : view.result === "loss" ? "bg-destructive/15 text-destructive" : "bg-muted"}`}>{resultText(view)}</span>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            1-hour chart. The shaded box is the zone. The dotted line is the level that broke.
          </p>
          <CandleChart
            candles={main.candles} t0={main.t0} step={main.step} zone={main.zone} swing={main.swing}
            bosIndex={main.bosIndex} direction={direction} lines={mainLines} markers={mainMarkers}
            ariaLabel={`${direction} trade, ${resultText(view)}`}
            showPrices={false}
          />

          {zoom && (
            <>
              <p className="text-xs text-muted-foreground pt-1">5-minute close-up of the entry. The shaded band is the 5-minute zone candle.</p>
              <CandleChart
                candles={zoom.candles} t0={zoom.t0} step={zoom.step} zone={zoom.zone} direction={direction} height={220}
                lines={[
                  { price: view.tp, label: "Target", color: CHART_COLORS.up, optional: true },
                  { price: view.entry, label: "Entry", color: CHART_COLORS.ink, dashed: true },
                  { price: view.sl, label: "Stop loss", color: CHART_COLORS.down },
                ]}
                markers={[
                  { i: zoom.entryIndex, price: view.entry, color: CHART_COLORS.ink },
                  ...(zoom.exitIndex !== null ? [{ i: zoom.exitIndex, price: win ? view.tp : view.sl, color: exitColor, r: 6 }] : []),
                ]}
                ariaLabel="5-minute close-up" showPrices={false}
              />
            </>
          )}

          <dl className="divide-y divide-border/60 text-sm">
            {traits && FEATURES.filter((f) => f.key !== "direction").map((f) => <Info key={f.key} label={f.label} value={featureText(f.key, traits[f.key])} />)}
            {traits && view.result !== "win" && <Info label="Best point reached" value={`${fmtPerTrade(traits.best)} in profit`} />}
            <Info label="Entry" value={fmtPrice(view.entry)} />
            <Info label="Stop loss" value={fmtPrice(view.sl)} />
            <Info label="Target" value={fmtPrice(view.tp)} />
            <Info label="Opened" value={fmtDayTime(view.entryTime)} />
            <Info label="Closed" value={view.exitTime ? fmtDayTime(view.exitTime) : "Still open"} />
          </dl>
          <p className="text-[11px] text-muted-foreground">Times are UTC.</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Info({ label, value }) {
  return (
    <div className="flex items-center justify-between gap-3 min-h-[44px]">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-semibold text-right">{value}</dd>
    </div>
  );
}
