import React, { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  listConnections,
  connectDeriv as apiConnectDeriv,
  connectMt5 as apiConnectMt5,
  disconnectBroker,
  syncBroker,
} from "@/api/broker";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { cn } from "@/lib/utils";
import { Plus, Trash2, Loader2, Link2, AlertTriangle, RefreshCw } from "lucide-react";

function timeAgo(iso) {
  if (!iso) return "never";
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  return Math.floor(h / 24) + "d ago";
}

const errMsg = (e) => e?.response?.data?.error || e?.data?.error || e?.message || "Something went wrong";

const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// Plain-words result of a manual sync for one account.
function syncMessage(r) {
  if (!r) return null;
  if (r.error) return { error: r.error };
  if (r.skipped === "backoff") return { info: `Deriv asked us to slow down. Next attempt ${r.retry_at ? "at " + clock(r.retry_at) : "shortly"} — it happens automatically.` };
  if (r.skipped === "busy") return { info: "A sync for this account just ran or is running. Try again in a moment." };
  return { info: `${r.synced || 0} new trade(s)${r.updated ? `, ${r.updated} updated` : ""}.` };
}

export default function ConnectedAccounts() {
  const { user } = useCurrentUser();
  const queryClient = useQueryClient();
  const [showDeriv, setShowDeriv] = useState(false);
  const [showMt5, setShowMt5] = useState(false);
  const [derivToken, setDerivToken] = useState("");
  const [mt5, setMt5] = useState({ login: "", server: "", password: "" });
  const [busy, setBusy] = useState(false);
  const [workingId, setWorkingId] = useState(null);
  const [err, setErr] = useState(null);
  const [note, setNote] = useState(null);

  const { data: allConnections = [] } = useQuery({
    queryKey: ["brokerConnections", user?.id],
    queryFn: () => listConnections(),
    enabled: !!user?.id,
  });

  // Disconnecting wipes the stored token; the account simply stops being listed.
  const connections = allConnections.filter((c) => c.status !== "disconnected");

  const reload = () => {
    queryClient.invalidateQueries({ queryKey: ["brokerConnections"] });
    queryClient.invalidateQueries({ queryKey: ["brokerTrades"] });
    queryClient.invalidateQueries({ queryKey: ["trades"] }); // broker trades are journaled automatically
  };

  // After connecting, pull history straight away so the journal isn't empty until tomorrow.
  const firstSync = async () => {
    try {
      const { results } = await syncBroker(true);
      const n = results.reduce((s, r) => s + (r.synced || 0), 0);
      const failed = results.find((r) => r.error);
      setNote(failed ? `Connected, but the first sync failed: ${failed.error}` : `Connected. ${n} trade${n === 1 ? "" : "s"} imported.`);
    } catch (e) {
      setNote(`Connected, but the first sync failed: ${errMsg(e)}`);
    }
  };

  const connectDeriv = async () => {
    setBusy(true); setErr(null); setNote(null);
    try {
      await apiConnectDeriv(derivToken.trim());
      setDerivToken(""); setShowDeriv(false);
      await firstSync();
      reload();
    } catch (e) {
      setErr(errMsg(e));
    } finally { setBusy(false); }
  };

  const connectMt5 = async () => {
    setBusy(true); setErr(null); setNote(null);
    try {
      await apiConnectMt5(mt5);
      setMt5({ login: "", server: "", password: "" }); setShowMt5(false);
      await firstSync();
      reload();
    } catch (e) {
      setErr(errMsg(e));
    } finally { setBusy(false); }
  };

  const disconnect = async (id) => {
    if (!confirm("Disconnect this account? Synced trades are kept.")) return;
    setBusy(true);
    try {
      await disconnectBroker(id);
      reload();
    } catch (e) {
      setErr(errMsg(e));
    } finally { setBusy(false); }
  };

  const syncNow = async (c) => {
    setWorkingId(c.id); setErr(null); setNote(null);
    try {
      const { results } = await syncBroker(true);
      const msg = syncMessage(results.find((r) => r.connectionId === c.id));
      if (msg?.error) setErr(msg.error);
      else if (msg?.info) setNote(msg.info);
      reload();
    } catch (e) {
      setErr(errMsg(e));
    } finally { setWorkingId(null); }
  };

  const statusBadge = (c) => {
    const retrying = c.status === "connected" && c.last_error;
    const label = retrying ? "retrying" : c.status;
    return (
      <span className={cn("text-[11px] font-bold px-2 py-0.5 rounded-full",
        retrying ? "bg-warning/15 text-warning"
          : c.status === "connected" ? "bg-success/15 text-success"
          : c.status === "error" ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground")}>
        {label}
      </span>
    );
  };

  const inputCls = "w-full h-9 bg-background border border-border/60 rounded-lg px-3 text-sm";
  const primaryBtn = "flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50";

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Link2 className="w-5 h-5 text-primary" />
        <h2 className="font-bold">Connected Accounts</h2>
      </div>

      {connections.length > 0 && (
        <div className="space-y-2">
          {connections.map(c => {
            const working = workingId === c.id;
            return (
              <div key={c.id} className="p-3 bg-card border border-border/60 rounded-xl space-y-2">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center flex-shrink-0">
                    <span className="text-xs font-bold text-primary">{c.broker === "deriv" ? "D" : "M"}</span>
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold truncate">{c.display_name || c.account_id}</p>
                    <p className="text-xs text-muted-foreground">
                      {c.broker === "deriv" ? "Deriv" : "MT5"} · {c.account_type}
                      {` · synced ${timeAgo(c.last_synced_at)}`}
                    </p>
                  </div>
                  {statusBadge(c)}
                </div>

                {c.status === "connected" && c.next_retry_at && new Date(c.next_retry_at) > new Date() && (
                  <p className="text-[11px] text-muted-foreground">Next automatic attempt at {clock(c.next_retry_at)}</p>
                )}
                {c.last_error && (
                  <p className="text-xs text-destructive flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                    <span>
                      {c.last_error}
                      {c.status === "error" && c.broker === "deriv" && " — reconnect with a fresh token."}
                    </span>
                  </p>
                )}

                <div className="flex flex-wrap gap-2">
                  {(
                    <>
                      <button onClick={() => syncNow(c)} disabled={busy || working}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-card border border-border/60 text-xs font-semibold hover:bg-accent disabled:opacity-50">
                        {working ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} Sync now
                      </button>
                    </>
                  )}
                  <button onClick={() => disconnect(c.id)} disabled={busy}
                    className="ml-auto w-8 h-8 rounded-lg bg-destructive/10 text-destructive flex items-center justify-center hover:bg-destructive/20 disabled:opacity-50">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {err && (
        <p className="text-xs text-destructive flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5" />{err}
        </p>
      )}
      {note && !err && <p className="text-xs text-muted-foreground">{note}</p>}

      <div className="flex flex-wrap gap-2">
        <button onClick={() => setShowDeriv(p => !p)}
          className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-primary/10 text-primary text-xs font-semibold border border-primary/20 hover:bg-primary/20">
          <Plus className="w-3.5 h-3.5" /> Connect Deriv
        </button>
        <button onClick={() => setShowMt5(p => !p)}
          className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-card border border-border/60 text-xs font-semibold hover:bg-accent">
          <Plus className="w-3.5 h-3.5" /> Connect MT5
        </button>
      </div>

      {showDeriv && (
        <div className="space-y-2 p-4 bg-card border border-border/60 rounded-xl">
          <p className="text-xs text-muted-foreground">
            Create a <b>Personal Access Token</b> at <b>developers.deriv.com → Dashboard → API tokens</b> (not the
            API-token page inside the Deriv trading site) and paste it here. Deriv requires the Trade scope to read
            trade history — SynthEdge only reads your closed trades and never places trades. The token is encrypted
            at rest and never sent back to your browser.
          </p>
          <input type="password" value={derivToken} onChange={e => setDerivToken(e.target.value)}
            placeholder="Deriv Personal Access Token" className={inputCls} autoComplete="off" />
          <button onClick={connectDeriv} disabled={busy || !derivToken.trim()} className={primaryBtn}>
            {busy && <Loader2 className="w-4 h-4 animate-spin" />} Connect
          </button>
        </div>
      )}

      {showMt5 && (
        <div className="space-y-2 p-4 bg-card border border-border/60 rounded-xl">
          <p className="text-xs text-muted-foreground">
            Credentials are sent securely to MetaAPI and never stored in the database. Use your <b>investor</b> (read-only) password.
          </p>
          <input value={mt5.login} onChange={e => setMt5({ ...mt5, login: e.target.value })} placeholder="MT5 login" className={inputCls} />
          <input value={mt5.server} onChange={e => setMt5({ ...mt5, server: e.target.value })} placeholder="Server (e.g. Exness-Server)" className={inputCls} />
          <input type="password" value={mt5.password} onChange={e => setMt5({ ...mt5, password: e.target.value })} placeholder="Investor password" className={inputCls} autoComplete="off" />
          <button onClick={connectMt5} disabled={busy || !mt5.login || !mt5.server || !mt5.password} className={primaryBtn}>
            {busy && <Loader2 className="w-4 h-4 animate-spin" />} Connect
          </button>
        </div>
      )}

      {connections.length === 0 && !showDeriv && !showMt5 && (
        <p className="text-xs text-muted-foreground">No broker accounts connected yet.</p>
      )}
    </div>
  );
}
