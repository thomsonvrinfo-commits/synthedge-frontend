import React from "react";
import { listTrades } from "@/api/trades";
import { getMyProfileAsList } from "@/api/profile";
import { useQuery } from "@tanstack/react-query";
import { Sparkles, Lock, Crown, ChevronDown } from "lucide-react";
import { Link } from "react-router-dom";
import { computeStats } from "@/lib/traderUtils";
import { subDays, isAfter } from "date-fns";
import { useDataset } from "@/hooks/useDataset";
import { useProAccess } from "@/hooks/useProAccess";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useIsMobile } from "@/hooks/use-mobile";

import KPICard from "@/components/intelligence/KPICard";
import Section1ExecSummary from "@/components/intelligence/Section1ExecSummary";
import Section2PerformanceIntel from "@/components/intelligence/Section2PerformanceIntel";
import Section3BehavioralIntel from "@/components/intelligence/Section3BehavioralIntel";
import Section4TradingDNA from "@/components/intelligence/Section4TradingDNA";
import Section5ActionPlan from "@/components/intelligence/Section5ActionPlan";
import Section6GrowthTimeline from "@/components/intelligence/Section6GrowthTimeline";
import Section7Achievements from "@/components/intelligence/Section7Achievements";

// A collapsible block: on phones the deeper sections start closed so the page opens short;
// on larger screens everything is open and the toggle row is hidden.
function Fold({ title, open, children }) {
  return (
    <details open={open} className="group">
      <summary className="md:hidden list-none flex items-center justify-between px-4 min-h-[48px] rounded-xl border border-border/60 bg-card text-sm font-semibold cursor-pointer [&::-webkit-details-marker]:hidden">
        {title}
        <ChevronDown className="w-4 h-4 text-muted-foreground transition-transform group-open:rotate-180" />
      </summary>
      <div className="mt-3 md:mt-0">{children}</div>
    </details>
  );
}

export default function Assistant() {
  const isMobile = useIsMobile();
  const { filterTrades } = useDataset();
  const { isPro, isLoading: subLoading } = useProAccess();
  const { user, isLoading: userLoading } = useCurrentUser();

  // Same cache entry as Journal / Dashboard, so opening this page after logging trades is instant and current.
  const { data: allTrades = [], isPending: isLoading } = useQuery({
    queryKey: ["trades", user?.id],
    queryFn: () => listTrades({ limit: 1000 }),
    enabled: !!user?.id,
    staleTime: 5 * 60 * 1000,
  });
  const { data: profiles = [] } = useQuery({
    queryKey: ["traderProfile", user?.id],
    queryFn: getMyProfileAsList,
    enabled: !!user?.id,
  });

  // filterTrades normalizes + filters by dataset — do NOT re-normalize
  const trades = filterTrades(allTrades);
  const stats = computeStats(trades);

  // KPI change vs last 30 days — use canonical createdAt
  const last30 = trades.filter(t => t.createdAt && isAfter(new Date(t.createdAt), subDays(new Date(), 30)));
  const prev30 = trades.filter(t => t.createdAt && isAfter(new Date(t.createdAt), subDays(new Date(), 60)) && !isAfter(new Date(t.createdAt), subDays(new Date(), 30)));
  const last30Stats = computeStats(last30);
  const prev30Stats = computeStats(prev30);
  const wrChange = prev30Stats.total > 0 ? parseFloat((last30Stats.winRate - prev30Stats.winRate).toFixed(1)) : 0;
  const rChange = prev30Stats.total > 0 ? parseFloat((last30Stats.avgR - prev30Stats.avgR).toFixed(2)) : 0;

  if (subLoading || isLoading || userLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!isPro) {
    return (
      <div className="flex flex-col items-center justify-center py-24 text-center">
        <div className="w-16 h-16 rounded-2xl bg-warning/10 flex items-center justify-center mb-4">
          <Lock className="w-7 h-7 text-warning" />
        </div>
        <h3 className="font-bold text-lg">Pro Feature</h3>
        <p className="text-sm text-muted-foreground mt-2 max-w-sm">
          Trading Intelligence is available on SynthEdge Pro. Upgrade to unlock AI-powered analysis of your trades.
        </p>
        <Link to="/upgrade" className="mt-5 flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors">
          <Crown className="w-4 h-4" /> Upgrade to Pro
        </Link>
      </div>
    );
  }

  return (
    <div className="max-w-[1300px] pb-20 space-y-4">
      <h1 className="text-xl sm:text-2xl font-black">Insights</h1>

      {trades.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-24 text-center">
          <div className="w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center mb-4">
            <Sparkles className="w-7 h-7 text-primary" />
          </div>
          <h3 className="font-bold text-lg">No data to analyze yet</h3>
          <p className="text-sm text-muted-foreground mt-2 max-w-sm">Start logging trades in your journal. Once you have trades, the AI will analyze your patterns and provide actionable coaching.</p>
          <Link to="/journal" className="mt-5 px-5 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors">
            Log Your First Trade
          </Link>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <KPICard label="Win Rate" value={stats.winRate} max={100} displayValue={`${stats.winRate}%`} change={wrChange} color="hsl(142 71% 45%)" />
            <KPICard label="Avg R" value={Math.max(0, Math.min(100, stats.avgR * 33))} max={100} displayValue={`${stats.avgR > 0 ? "+" : ""}${stats.avgR}R`} change={rChange} color="hsl(280 65% 60%)" />
            <KPICard label="Expectancy" value={Math.max(0, Math.min(100, stats.expectancyR * 33))} max={100} displayValue={`${stats.expectancyR > 0 ? "+" : ""}${stats.expectancyR}R`} color="hsl(217 91% 60%)" />
            <KPICard label="Trades" value={Math.min(100, stats.total)} max={100} displayValue={`${stats.total}`} color="hsl(45 93% 47%)" />
          </div>

          <Section1ExecSummary stats={stats} trades={trades} />

          <Fold title="Performance" open={!isMobile}><Section2PerformanceIntel stats={stats} trades={trades} /></Fold>
          <Fold title="Behavior" open={!isMobile}><Section3BehavioralIntel stats={stats} trades={trades} /></Fold>
          <Fold title="Trading DNA" open={!isMobile}><Section4TradingDNA stats={stats} trades={trades} /></Fold>
          <Fold title="Action plan" open={!isMobile}><Section5ActionPlan stats={stats} trades={trades} /></Fold>
          <Fold title="Growth" open={!isMobile}><Section6GrowthTimeline trades={trades} /></Fold>
          <Fold title="Achievements" open={!isMobile}><Section7Achievements trades={trades} /></Fold>
        </>
      )}
    </div>
  );
}