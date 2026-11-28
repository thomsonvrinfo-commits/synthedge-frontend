import React, { useState } from "react";
import { CheckCircle2, Circle } from "lucide-react";
import { cn } from "@/lib/utils";
import SectionHeader from "./SectionHeader";

function generateActions(stats, trades) {
  const actions = [];
  const badEmotions = ["FOMO","Revenge","Anxious","Frustrated","Fearful"];
  const badCount = trades.filter(t => badEmotions.includes(t.emotional_state)).length;

  if (stats.bestSetup) actions.push(`Trade ${stats.bestSetup.name} setups only`);
  if (stats.bestSession) actions.push(`Focus on ${stats.bestSession.name} Session trades`);
  actions.push("Risk maximum 1% per trade");

  const sorted = [...trades].sort((a,b) => new Date(a.trade_date)-new Date(b.trade_date));
  let cur = 0, afterLoss = 0, afterLossLoss = 0;
  sorted.forEach(t => {
    if (cur >= 2) { afterLoss++; if (t.result === "Loss") afterLossLoss++; }
    if (t.result === "Loss") cur++; else cur = 0;
  });
  if (afterLoss > 3 && afterLossLoss / afterLoss > 0.4) actions.push("Stop after 2 consecutive losses");

  if (stats.bestSetup) actions.push(`Wait for ${stats.bestSetup.name} confirmation before entry`);
  actions.push("Complete journal after every trade");
  if (badCount > trades.length * 0.15) actions.push("Meditate 5 minutes before trading sessions");
  if (stats.avgRR < 2) actions.push("Target minimum 2:1 RR on all trades");

  return actions.slice(0, 6);
}

export default function Section5ActionPlan({ stats, trades }) {
  const actions = generateActions(stats, trades);
  const [checked, setChecked] = useState(new Set());
  const toggle = (i) => setChecked(p => { const n = new Set(p); n.has(i) ? n.delete(i) : n.add(i); return n; });

  return (
    <div className="bg-card/50 border border-border/60 rounded-2xl p-5" id="action-plan">
      <SectionHeader number={5} title="Action plan" />
      <div className="grid grid-cols-1 gap-5">
        {/* Checklist */}
        <div>
          <div className="space-y-2">
            {actions.map((action, i) => (
              <button key={i} onClick={() => toggle(i)}
                className={cn("w-full flex items-center gap-2.5 p-2.5 rounded-xl border text-left transition-all text-xs",
                  checked.has(i)
                    ? "bg-emerald-500/8 border-emerald-500/25 text-muted-foreground"
                    : "bg-secondary/20 border-border/40 hover:border-primary/30 text-foreground"
                )}>
                {checked.has(i)
                  ? <CheckCircle2 className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                  : <Circle className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                }
                <span className={cn("font-medium", checked.has(i) && "line-through")}>{action}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}