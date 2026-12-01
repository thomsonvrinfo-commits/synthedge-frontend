import React, { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useProAccess } from "@/hooks/useProAccess";
import { getUsageStats } from "@/api/usage";
import UsageStatsView from "@/components/autobacktest/UsageStatsView";

export default function AdminUsage() {
  const { isAdmin, isLoading } = useProAccess();
  const [days, setDays] = useState(30);
  const { data, isLoading: loadingStats, error } = useQuery({
    queryKey: ["usageStats", days],
    queryFn: () => getUsageStats(days),
    enabled: !!isAdmin,
    staleTime: 60 * 1000,
  });

  return (
    <div className="space-y-6 max-w-3xl mx-auto">
      <div>
        <Link to="/backtest/auto" className="inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground mb-2">
          <ArrowLeft className="w-3.5 h-3.5" /> Auto-Backtest
        </Link>
        <h1 className="text-2xl font-black leading-tight">Auto-Backtest usage</h1>
        <p className="text-sm text-muted-foreground">How people are using the feature. Only admins can see this page.</p>
      </div>

      {!isLoading && !isAdmin && (
        <div className="rounded-2xl border border-border/60 bg-card p-5 text-sm">This page is for admins only.</div>
      )}
      {isAdmin && loadingStats && <div className="text-sm text-muted-foreground">Loading…</div>}
      {isAdmin && error && (
        <div className="rounded-2xl border border-destructive/30 bg-destructive/10 text-destructive p-4 text-sm" role="alert">
          Could not load the stats. If you just added this feature, make sure the worker and the database migration are deployed.
        </div>
      )}
      {isAdmin && data && <UsageStatsView stats={data} days={days} onDaysChange={setDays} />}
    </div>
  );
}
