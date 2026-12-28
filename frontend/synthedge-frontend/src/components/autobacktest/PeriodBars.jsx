import React from "react";
import { fmtSignedMoney } from "@/lib/autoBacktest/report";

/** Gain or loss per month (or per year for long periods). */
export default function PeriodBars({ periods }) {
  const { items, unit } = periods;
  const W = 324, H = 142, ZERO = 66, MAX = 46;
  const biggest = Math.max(1, ...items.map((p) => Math.abs(p.change)));
  const slot = W / items.length;
  const barW = Math.min(20, slot * 0.66);
  const every = Math.ceil(items.length / 12);
  const up = items.filter((p) => p.change > 0.5).length;
  const down = items.filter((p) => p.change < -0.5).length;
  const labelled = items.length <= 12;

  return (
    <>
      <h2 className="font-bold">{unit === "month" ? "Month by month" : "Year by year"}</h2>
      <p className="text-xs text-muted-foreground">{up} {unit}{up === 1 ? "" : "s"} up, {down} down</p>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label={items.map((p) => `${p.name} ${fmtSignedMoney(p.change)}`).join(", ")}>
        <line x1="0" x2={W} y1={ZERO} y2={ZERO} stroke="hsl(var(--border))" />
        {items.map((p, i) => {
          const cx = slot * (i + 0.5);
          const h = Math.abs(p.change) < 0.5 ? 0 : Math.max(2, (Math.abs(p.change) / biggest) * MAX);
          const gain = p.change >= 0;
          return (
            <g key={p.name}>
              {h > 0 && <rect x={cx - barW / 2} y={gain ? ZERO - h : ZERO} width={barW} height={h} rx={Math.min(3, barW / 3)} fill={gain ? "hsl(var(--success))" : "hsl(var(--destructive))"} />}
              {labelled && <text x={cx} y={gain ? ZERO - h - 4 : ZERO + h + 10} fontSize="8.5" textAnchor="middle" fill="hsl(var(--muted-foreground))">{fmtSignedMoney(p.change).replace("$", "")}</text>}
              {i % every === 0 && <text x={cx} y={H - 2} fontSize="10" textAnchor="middle" fill="hsl(var(--muted-foreground))">{items.length > 7 && unit === "month" ? p.label[0] : p.label}</text>}
            </g>
          );
        })}
      </svg>
    </>
  );
}
