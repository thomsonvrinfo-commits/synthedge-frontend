import React, { useMemo } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import CandleChart, { fmtTime, CHART_COLORS } from "./CandleChart";
import { buildTradeView } from "@/lib/autoBacktest/tradeView";

const rText = (r) => (r === null ? "Still open" : `${r > 0 ? "+" : "−"}${Math.abs(r).toFixed(1)}R`);

export default function TradeDetail({ trade, setup, h1, m5, onClose }) {
  const view = useMemo(() => (trade && setup ? buildTradeView(trade, setup, h1, m5) : null), [trade, setup, h1, m5]);
  if (!view) return null;
  const { main, zoom, direction } = view;
  const win = view.result === "win";
  const exitColor = win ? CHART_COLORS.up : CHART_COLORS.down;

  const mainLines = [
    { price: view.tp, label: "TP", color: CHART_COLORS.up },
    { price: view.entry, label: "Entry", color: CHART_COLORS.ink, dashed: true },
    { price: view.sl, label: "SL", color: CHART_COLORS.down },
  ];
  const mainMarkers = [{ i: main.entryIndex, price: view.entry, color: CHART_COLORS.ink }];
  if (main.exitIndex !== null) mainMarkers.push({ i: main.exitIndex, price: win ? view.tp : view.sl, color: exitColor, r: 6 });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className={direction === "buy" ? "text-success" : "text-destructive"}>{direction === "buy" ? "BUY" : "SELL"}</span>
            <span className="text-sm font-normal text-muted-foreground">#{trade.id}</span>
            <span className={`ml-auto font-bold ${view.result === "win" ? "text-success" : view.result === "loss" ? "text-destructive" : ""}`}>{rText(view.r)}</span>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            H1 chart. The shaded box is the zone, the dotted line is the swing that was broken (BOS).
          </p>
          <CandleChart
            candles={main.candles} t0={main.t0} step={main.step} zone={main.zone} swing={main.swing}
            bosIndex={main.bosIndex} direction={direction} lines={mainLines} markers={mainMarkers}
            ariaLabel={`${direction} trade ${trade.id}, ${rText(view.r)}`}
          />

          {zoom && (
            <>
              <p className="text-xs text-muted-foreground pt-1">M5 zoom around the entry. The shaded band is the M5 zone candle.</p>
              <CandleChart
                candles={zoom.candles} t0={zoom.t0} step={zoom.step} zone={zoom.zone} direction={direction} height={220}
                lines={[
                  { price: view.tp, label: "TP", color: CHART_COLORS.up, optional: true },
                  { price: view.entry, label: "Entry", color: CHART_COLORS.ink, dashed: true },
                  { price: view.sl, label: "SL", color: CHART_COLORS.down },
                ]}
                markers={[
                  { i: zoom.entryIndex, price: view.entry, color: CHART_COLORS.ink },
                  ...(zoom.exitIndex !== null ? [{ i: zoom.exitIndex, price: win ? view.tp : view.sl, color: exitColor, r: 6 }] : []),
                ]}
                ariaLabel="M5 zoom"
              />
            </>
          )}

          <div className="grid grid-cols-2 gap-2 text-sm">
            <Info label="Entered" value={fmtTime(view.entryTime)} />
            <Info label="Closed" value={view.exitTime ? fmtTime(view.exitTime) : "Still open"} />
            <Info label="Stop loss" value={String(view.sl)} />
            <Info label="Take profit" value={String(view.tp)} />
          </div>
          <p className="text-[11px] text-muted-foreground">Times are UTC.</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Info({ label, value }) {
  return (
    <div className="rounded-lg bg-muted/50 px-3 py-2">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="font-semibold">{value}</div>
    </div>
  );
}
