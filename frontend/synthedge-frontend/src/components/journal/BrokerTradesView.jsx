import React, { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listConnections, listBrokerTrades, syncBroker } from "@/api/broker";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { cn } from "@/lib/utils";
import { AlertTriangle, RefreshCw, Radio } from "lucide-react";
import BrokerTradeDetail from "./BrokerTradeDetail";

function brokerBadge(broker) {
  return broker === "deriv" ? "Deriv" : "MT5";
}
const QUALITY_BADGE = {
  partial: { text: "details loading", cls: "bg-warning/15 text-warning" },
  legacy: { text: "re-checking", cls: "bg-warning/15 text-warning" },
  imported: { text: "imported", cls: "bg-muted text-muted-foreground" },
};
function tradeSubtitle(t) {
  const when = new Date(t.closed_at || t.opened_at).toLocaleString();
  if (t.broker === "deriv") {
    const stake = t.stake != null ? `Stake ${Number(t.stake).toFixed(2)}` : null;
    return [t.contract_type, stake, when].filter(Boolean).join(" · ");
  }
  return [t.side.toUpperCase(), t.volume != null ? t.volume : null, when].filter(v => v !== null).join(" · ");
}
function timeAgo(iso) {
  if (!iso) return "never";
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  return Math.floor(h / 24) + "d ago";
}

export default function BrokerTradesView() {
  const { user } = useCurrentUser();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [syncError, setSyncError] = useState(null);

  const { data: connections = [] } = useQuery({
    queryKey: ["brokerConnections", user?.id],
    queryFn: () => listConnections(),
    enabled: !!user?.id,
  });
  const { data: trades = [], isLoading } = useQuery({
    queryKey: ["brokerTrades", user?.id],
    queryFn: () => listBrokerTrades({ accountType: "live", limit: 500 }),
    enabled: !!user?.id,
  });

  const errorConns = connections.filter(c => c.status === "error");
  const lastSync = connections.map(c => c.last_synced_at).filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0];

  // "Refresh" now really asks the broker for new trades (it used to only re-read our own database).
  const refresh = async () => {
    setRefreshing(true);
    setSyncError(null);
    try {
      const { results } = await syncBroker(true);
      const failed = results.find(r => r.error);
      const waiting = results.find(r => r.skipped === "backoff");
      if (failed) setSyncError(failed.error);
      else if (waiting) setSyncError("Deriv asked us to slow down — SynthEdge will retry automatically" + (waiting.retry_at ? " at " + new Date(waiting.retry_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "") + ".");
    } catch (e) {
      setSyncError(e?.message || "Sync failed");
    } finally {
      queryClient.invalidateQueries({ queryKey: ["brokerTrades"] });
      queryClient.invalidateQueries({ queryKey: ["brokerConnections"] });
      queryClient.invalidateQueries({ queryKey: ["trades"] }); // new broker trades are journaled automatically
      setRefreshing(false);
    }
  };

  return (
    <div className="space-y-3">
      {errorConns.length > 0 && (
        <div className="flex items-center gap-2 px-3 py-2.5 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-sm">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          <span>
            {errorConns.length} account{errorConns.length !== 1 ? "s" : ""} failed to sync ({errorConns.map(c => c.display_name || c.account_id).join(", ")}).{" "}
            <button onClick={refresh} className="underline">Retry</button>
          </span>
        </div>
      )}

      {syncError && <p className="text-xs text-destructive">{syncError}</p>}

      <div className="flex items-center justify-between">
        <p className="text-xs text-muted-foreground">
          {connections.length ? `Last synced ${timeAgo(lastSync)}` : "No connected accounts yet"}
        </p>
        <button onClick={refresh} disabled={refreshing} className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50">
          <RefreshCw className={cn("w-3.5 h-3.5", refreshing && "animate-spin")} /> {refreshing ? "Syncing…" : "Refresh"}
        </button>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-10">
          <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
        </div>
      ) : !connections.length ? (
        <div className="flex flex-col items-center justify-center h-48 text-center bg-card border border-border/60 rounded-2xl">
          <Radio className="w-8 h-8 text-muted-foreground/30 mb-3" />
          <p className="text-sm text-muted-foreground max-w-xs">Connect a broker account in Settings to auto-import your trades.</p>
        </div>
      ) : !trades.length ? (
        <div className="flex flex-col items-center justify-center h-48 text-center bg-card border border-border/60 rounded-2xl">
          <p className="text-sm text-muted-foreground">Your next trade will appear here automatically.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {trades.map(t => (
            <button
              key={t.id}
              onClick={() => setSelected(t)}
              className="w-full flex items-center gap-3 p-3 bg-card border border-border/60 rounded-xl hover:bg-accent/40 transition-colors text-left"
            >
              <span className={cn("text-[11px] font-bold px-2 py-0.5 rounded-md flex-shrink-0", t.broker === "deriv" ? "bg-primary/15 text-primary" : "bg-warning/15 text-warning")}>
                {brokerBadge(t.broker)}
              </span>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold truncate">
                  {t.symbol}
                  {QUALITY_BADGE[t.data_quality] && (
                    <span className={cn("ml-2 align-middle text-[10px] font-semibold px-1.5 py-0.5 rounded-md", QUALITY_BADGE[t.data_quality].cls)}>
                      {QUALITY_BADGE[t.data_quality].text}
                    </span>
                  )}
                </p>
                <p className="text-xs text-muted-foreground truncate">{tradeSubtitle(t)}</p>
              </div>
              <div className="text-right flex-shrink-0">
                <p className={cn("text-sm font-bold", t.result === "win" ? "text-success" : t.result === "loss" ? "text-destructive" : "text-muted-foreground")}>
                  {t.result.toUpperCase()}
                </p>
                <p className={cn("text-xs font-mono", Number(t.pnl) >= 0 ? "text-success" : "text-destructive")}>
                  {Number(t.pnl) >= 0 ? "+" : ""}{Number(t.pnl).toFixed(2)}
                </p>
              </div>
            </button>
          ))}
        </div>
      )}

      <BrokerTradeDetail trade={selected} open={!!selected} onClose={() => setSelected(null)} />
    </div>
  );
}