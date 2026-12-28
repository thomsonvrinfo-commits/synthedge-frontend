import React, { useId, useState } from "react";
import { fmtDay, fmtMoney } from "@/lib/autoBacktest/report";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const W = 326, H = 190, PLOT_W = 278, TOP = 8, BOTTOM = 168;

/** About three round money levels covering [lo, hi]. */
export function moneyTicks(lo, hi) {
  const raw = (hi - lo) / 3 || 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
  return out;
}

/** Date labels: years for long periods, months for medium ones, the two end dates for short ones. */
export function timeTicks(from, to) {
  const days = (to - from) / 86400;
  if (days < 75) return [{ t: from, label: fmtDay(from) }, { t: to, label: fmtDay(to) }];
  const years = days > 800;
  const start = new Date(from * 1000);
  const all = [];
  let y = start.getUTCFullYear();
  let m = years ? 0 : start.getUTCMonth();
  for (;;) {
    const t = Date.UTC(y, m, 1) / 1000;
    if (t > to) break;
    if (t >= from) all.push({ t, label: years ? String(y) : MON[m] });
    if (years) y += 1; else { m += 1; if (m > 11) { m = 0; y += 1; } }
  }
  const every = Math.ceil(all.length / 6);
  return all.filter((_, i) => i % every === 0);
}

/** Balance over time. Sliding a finger (or mouse) along it shows the balance at that point. */
export default function BalanceChart({ curve, from, to, selected, onSelect }) {
  const gradient = useId();
  const [hovering, setHovering] = useState(false);
  const values = curve.map((p) => p.balance);
  const min = Math.min(...values), max = Math.max(...values);
  const pad = (max - min) * 0.1 || 50;
  const lo = min - pad, hi = max + pad;
  const span = to - from || 1;
  const X = (t) => (PLOT_W * (t - from)) / span;
  const Y = (v) => BOTTOM - ((v - lo) / (hi - lo)) * (BOTTOM - TOP);
  const line = curve.map((p, i) => `${i ? "L" : "M"}${X(p.time).toFixed(1)} ${Y(p.balance).toFixed(1)}`).join(" ");
  const last = curve[curve.length - 1];
  const index = selected ?? curve.length - 1;
  const point = curve[index] ?? last;
  // The balance holds until the next trade closes, so the line runs flat to the end of the period.
  const full = `${line} L${PLOT_W} ${Y(last.balance).toFixed(1)}`;

  const scrub = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = from + ((((e.clientX - r.left) / r.width) * W) / PLOT_W) * span;
    let lo_ = 0, hi_ = curve.length - 1;
    while (lo_ < hi_) { const mid = (lo_ + hi_ + 1) >> 1; if (curve[mid].time <= t) lo_ = mid; else hi_ = mid - 1; }
    setHovering(true);
    onSelect(lo_);
  };
  const reset = () => { setHovering(false); onSelect(null); };

  const xTicks = timeTicks(from, to);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" style={{ touchAction: "pan-y" }} onPointerDown={scrub} onPointerMove={scrub} onPointerLeave={reset} onPointerCancel={reset}
      role="img" aria-label={`Balance from ${fmtMoney(curve[0].balance)} to ${fmtMoney(last.balance)}, ${fmtDay(from)} to ${fmtDay(to)}`}>
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="hsl(var(--primary))" stopOpacity="0.2" />
          <stop offset="1" stopColor="hsl(var(--primary))" stopOpacity="0" />
        </linearGradient>
      </defs>
      {moneyTicks(lo, hi).map((v) => (
        <g key={v}>
          <line x1="0" x2={PLOT_W} y1={Y(v)} y2={Y(v)} stroke="hsl(var(--border))" strokeDasharray={v === curve[0].balance ? "3 4" : undefined} />
          <text x={PLOT_W + 6} y={Y(v) + 3} fontSize="10" fill="hsl(var(--muted-foreground))">{fmtMoney(v)}</text>
        </g>
      ))}
      <path d={`${full} L${PLOT_W} ${BOTTOM} L0 ${BOTTOM} Z`} fill={`url(#${gradient})`} />
      <path d={full} fill="none" stroke="hsl(var(--primary))" strokeWidth="2" strokeLinejoin="round" />
      {hovering && <line x1={X(point.time)} x2={X(point.time)} y1={TOP} y2={BOTTOM} stroke="hsl(var(--foreground))" strokeOpacity="0.25" />}
      <circle cx={hovering ? X(point.time) : PLOT_W} cy={Y(hovering ? point.balance : last.balance)} r="4.5" fill="hsl(var(--primary))" stroke="hsl(var(--card))" strokeWidth="2.5" />
      {xTicks.map((tick) => (
        <text key={tick.t} x={X(tick.t)} y={H - 4} fontSize="10" fill="hsl(var(--muted-foreground))" textAnchor={X(tick.t) < 14 ? "start" : X(tick.t) > PLOT_W - 14 ? "end" : "middle"}>{tick.label}</text>
      ))}
    </svg>
  );
}
