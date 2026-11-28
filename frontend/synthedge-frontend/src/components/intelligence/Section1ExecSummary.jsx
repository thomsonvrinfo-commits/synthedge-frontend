import React from "react";
import { cn } from "@/lib/utils";
import SectionHeader from "./SectionHeader";

function getTraderMaturity(stats) {
  const score = stats.winRate * 0.3 + stats.disciplineScore * 0.4 + Math.min(100, stats.avgRR * 33) * 0.3;
  if (score >= 85) return { grade: "A+", color: "text-emerald-400", desc: "Elite performance. Your systems are working at a high level." };
  if (score >= 75) return { grade: "A", color: "text-emerald-500", desc: "Strong development. You are on the right path." };
  if (score >= 65) return { grade: "B+", color: "text-primary", desc: "You are on the right path. Keep building consistency." };
  if (score >= 55) return { grade: "B", color: "text-primary", desc: "Solid foundation. Focus on reducing your biggest leak." };
  if (score >= 45) return { grade: "C+", color: "text-warning", desc: "Progress is visible. Discipline and consistency are key now." };
  return { grade: "C", color: "text-warning", desc: "Building phase. Focus on journaling and following your plan." };
}

function getBiggestLeak(trades) {
  const sorted = [...trades].sort((a, b) => new Date(a.trade_date) - new Date(b.trade_date));
  let cur = 0, afterLoss = 0, afterLossLoss = 0;
  sorted.forEach(t => {
    if (cur >= 2) { afterLoss++; if (t.result === "Loss") afterLossLoss++; }
    if (t.result === "Loss") cur++;
    else cur = 0;
  });
  const pct = afterLoss > 2 ? Math.round((afterLossLoss / afterLoss) * 100) : null;
  const fomoTrades = trades.filter(t => t.emotional_state === "FOMO").length;
  const revengeCount = trades.filter(t => t.emotional_state === "Revenge").length;
  if (pct && pct > 50) return { label: "Overtrading After Losses", detail: `${pct}% of losses occur after 2 consecutive losing trades.`, insight: "Fix this first to stop unnecessary losses." };
  if (revengeCount > trades.length * 0.1) return { label: "Revenge Trading", detail: `${revengeCount} revenge trades detected.`, insight: "Step away after consecutive losses. Never trade with emotions." };
  if (fomoTrades > trades.length * 0.15) return { label: "FOMO Entries", detail: `${Math.round((fomoTrades / trades.length) * 100)}% of trades taken out of FOMO.`, insight: "Wait for your setup. FOMO is costing you your edge." };
  // No pattern found in the data → say nothing. (This used to default to a made-up "Early Entries" finding.)
  return null;
}

export default function Section1ExecSummary({ stats, trades }) {
  if (!trades.length) return null;
  const maturity = getTraderMaturity(stats);
  const leak = getBiggestLeak(trades);
  const totalPL = trades.reduce((s, t) => s + (t.profit_loss || 0), 0);
  const bestSessionPct = stats.bestSession && totalPL > 0
    ? Math.round((stats.bestSession.pl / totalPL) * 100) : 0;
  const bestSetup = stats.bestSetup;

  // Only findings that come from the user's own data. Removed: "Potential Monthly Improvement" (an invented
  // dollar figure with a hard-coded fallback of +$120), "Confidence %" (just 50 + number of trades), and the
  // generic italic advice lines under every card.
  const cards = [
    {
      icon: "🎯", color: "border-emerald-500/30 bg-emerald-500/5", label: "Strongest edge",
      title: bestSetup ? bestSetup.name : stats.bestSession ? `${stats.bestSession.name} Session` : null,
      detail: bestSetup ? `${bestSetup.winRate}% win rate` : `${Math.round(stats.winRate)}% win rate overall`,
    },
    leak && {
      icon: "⚠️", color: "border-red-500/30 bg-red-500/5", label: "Biggest leak",
      title: leak.label, detail: leak.detail,
    },
    stats.bestSession && bestSessionPct > 0 && {
      icon: "🕐", color: "border-primary/30 bg-primary/5", label: "Best session",
      title: `${stats.bestSession.name} Session`, detail: `${bestSessionPct}% of profits`,
    },
  ].filter(c => c && c.title);

  return (
    <div className="bg-card/50 border border-border/60 rounded-2xl p-5">
      <SectionHeader number={1} title="Summary" />
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        {cards.map((c, i) => (
          <div key={i} className={cn("rounded-xl border p-3.5 flex flex-col gap-1.5", c.color)}>
            <p className="text-[11px] text-muted-foreground uppercase tracking-wide font-semibold">{c.icon} {c.label}</p>
            <p className="font-black leading-tight text-sm">{c.title}</p>
            <p className="text-[11px] text-muted-foreground">{c.detail}</p>
          </div>
        ))}
        <div className="rounded-xl border border-primary/30 bg-primary/5 p-3.5 flex flex-col gap-1.5">
          <p className="text-[11px] text-muted-foreground uppercase tracking-wide font-semibold">Trader grade</p>
          <div className={cn("text-3xl font-black leading-none", maturity.color)}>{maturity.grade}</div>
          <p className="text-[11px] text-muted-foreground">Based on {trades.length} trades</p>
        </div>
      </div>
    </div>
  );
}