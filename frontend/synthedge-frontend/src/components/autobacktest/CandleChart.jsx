import React from "react";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");

export function fmtTime(epoch, withMinutes = true) {
  const d = new Date(epoch * 1000);
  const base = `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${pad(d.getUTCHours())}`;
  return withMinutes ? `${base}:${pad(d.getUTCMinutes())}` : `${base}:00`;
}

export function fmtDate(epoch) {
  const d = new Date(epoch * 1000);
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

const COLORS = {
  up: "hsl(var(--success))",
  down: "hsl(var(--destructive))",
  text: "hsl(var(--muted-foreground))",
  ink: "hsl(var(--foreground))",
};

function fmtPrice(v) {
  const a = Math.abs(v);
  const d = a >= 1000 ? 2 : a >= 100 ? 3 : 4;
  return Number(v).toFixed(d);
}

/**
 * Generic candle chart.
 * candles: [[o,h,l,c], ...]   zone: { i0, i1, high, low }   swing: { i0, i1, price }
 * lines: [{ price, label, color, dashed, optional }]   markers: [{ i, price, color }]
 */
export default function CandleChart({ candles, t0, step, zone = null, swing = null, lines = [], markers = [], bosIndex = null, direction, height = 300, ariaLabel = "", showPrices = true }) {
  const W = 600, H = height, L = 8, R = 84, T = 14, B = 24;
  const n = candles.length;
  const st = (W - L - R) / n;
  const bw = Math.max(1.5, st * 0.62);

  let lo = Infinity, hi = -Infinity;
  for (const k of candles) { lo = Math.min(lo, k[2]); hi = Math.max(hi, k[1]); }
  const include = (v) => { lo = Math.min(lo, v); hi = Math.max(hi, v); };
  if (zone) { include(zone.high); include(zone.low); }
  if (swing) include(swing.price);
  const span = hi - lo || 1;
  const offChart = [];
  const shown = [];
  for (const ln of lines) {
    const near = ln.price >= lo - span * 0.5 && ln.price <= hi + span * 0.5;
    if (!ln.optional || near) { include(ln.price); shown.push(ln); } else offChart.push(ln);
  }
  const pd = (hi - lo) * 0.06;
  lo -= pd; hi += pd;
  const X = (i) => L + st * (i + 0.5);
  const Y = (v) => T + (H - T - B) * (hi - v) / (hi - lo);
  const xe = W - R;
  const showMinutes = step < 3600;
  const ticks = [0, Math.floor((n - 1) / 2), n - 1];

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label={ariaLabel || "Trade chart"}>
      {zone && (
        <rect
          x={X(zone.i0) - bw / 2} y={Y(zone.high)}
          width={Math.max(2, X(zone.i1) - X(zone.i0) + bw)} height={Math.max(1, Y(zone.low) - Y(zone.high))}
          fill={direction === "buy" ? COLORS.up : COLORS.down} fillOpacity="0.16"
        />
      )}
      {swing && (
        <line x1={X(swing.i0)} x2={X(swing.i1)} y1={Y(swing.price)} y2={Y(swing.price)} stroke={COLORS.text} strokeDasharray="2 3" strokeWidth="1.3" />
      )}
      {candles.map((k, i) => {
        const c = k[3] >= k[0] ? COLORS.up : COLORS.down;
        const x = X(i);
        return (
          <g key={i}>
            <line x1={x} x2={x} y1={Y(k[1])} y2={Y(k[2])} stroke={c} strokeWidth="1.3" />
            <rect x={x - bw / 2} y={Math.min(Y(k[0]), Y(k[3]))} width={bw} height={Math.max(1, Math.abs(Y(k[0]) - Y(k[3])))} fill={c} />
          </g>
        );
      })}
      {shown.map((ln) => (
        <g key={ln.label}>
          <line x1={zone ? X(zone.i0) : L} x2={xe} y1={Y(ln.price)} y2={Y(ln.price)} stroke={ln.color} strokeWidth="1.3" strokeDasharray={ln.dashed ? "4 3" : undefined} />
          <text x={xe + 4} y={Y(ln.price) + 4} fontSize="11" fill={COLORS.text}>{ln.label}{showPrices ? ` ${fmtPrice(ln.price)}` : ""}</text>
        </g>
      ))}
      {offChart.map((ln, k) => (
        <text key={ln.label} textAnchor="end" x={W - 4} y={direction === "buy" ? 12 + k * 13 : H - 6 - k * 13} fontSize="11" fill={COLORS.text}>
          {ln.label} {fmtPrice(ln.price)} {direction === "buy" ? "↑" : "↓"} off chart
        </text>
      ))}
      {bosIndex != null && bosIndex >= 0 && bosIndex < n && (
        <text textAnchor="middle" x={X(bosIndex)} y={direction === "buy" ? Y(candles[bosIndex][1]) - 6 : Y(candles[bosIndex][2]) + 14} fontSize="11" fill={COLORS.text}>Break</text>
      )}
      {markers.map((m, k) => (
        <circle key={k} cx={X(m.i)} cy={Y(m.price)} r={m.r || 5} fill={m.color} stroke="hsl(var(--card))" strokeWidth="2" />
      ))}
      {ticks.map((i, k) => (
        <text key={k} textAnchor={k === 0 ? "start" : k === 2 ? "end" : "middle"} x={k === 0 ? L : k === 2 ? xe : X(i)} y={H - 6} fontSize="11" fill={COLORS.text}>
          {fmtTime(t0 + i * step, showMinutes)}
        </text>
      ))}
    </svg>
  );
}

export { COLORS as CHART_COLORS };
