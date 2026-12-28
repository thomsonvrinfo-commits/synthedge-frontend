import React from "react";
import { Link } from "react-router-dom";
import { Lock } from "lucide-react";
import { trackUsage } from "@/api/usage";

export default function LockedView() {
  return (
    <div className="max-w-md mx-auto flex flex-col items-center text-center gap-4 py-16">
      <Lock className="w-12 h-12 text-primary" aria-hidden="true" />
      <h1 className="text-2xl font-black">Auto-Backtest is Premium</h1>
      <p className="text-sm text-muted-foreground">Your free trial or plan has ended. Upgrade to test the strategy on 18 markets, with history from 2015.</p>
      <Link to="/pricing" onClick={() => trackUsage("auto_backtest_locked_click", { feature: "page" })}
        className="w-full h-14 rounded-2xl bg-primary text-primary-foreground font-bold flex items-center justify-center">
        See plans
      </Link>
      <Link to="/backtest" className="min-h-[44px] flex items-center text-sm font-semibold text-muted-foreground">Back to Replay</Link>
    </div>
  );
}
