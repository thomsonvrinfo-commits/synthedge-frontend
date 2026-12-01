import React from "react";

export default function EquityChart({ equityR, highlight = null, height = 120 }) {
  const e = equityR;
  if (!e || e.length < 2) return null;
  const W = 600, H = height, p = 8;
  const mn = Math.min(0, ...e), mx = Math.max(0, ...e);
  const x = (i) => p + ((W - 2 * p) * i) / (e.length - 1);
  const y = (v) => H - p - ((H - 2 * p) * (v - mn)) / (mx - mn || 1);
  const pts = e.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label="Running total in R, trade by trade">
      <line x1={p} x2={W - p} y1={y(0)} y2={y(0)} stroke="hsl(var(--border))" />
      <polyline points={pts} fill="none" stroke="hsl(var(--primary))" strokeWidth="2" />
      {highlight != null && highlight >= 0 && highlight < e.length && (
        <circle cx={x(highlight)} cy={y(e[highlight])} r="5" fill="hsl(var(--success))" stroke="hsl(var(--card))" strokeWidth="2" />
      )}
    </svg>
  );
}
