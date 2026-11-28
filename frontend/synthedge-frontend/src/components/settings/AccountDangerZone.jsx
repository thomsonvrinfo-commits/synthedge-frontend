import React, { useState } from "react";
import { LogOut, Trash2, AlertTriangle } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/context/AuthContext";
import { deleteAccount } from "@/api/account";

/** Sign-out (works on every device) and permanent account deletion. */
export default function AccountDangerZone() {
  const { logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const canDelete = confirmText.trim() === "DELETE" && !busy;

  const handleDelete = async () => {
    setBusy(true);
    setError("");
    try {
      await deleteAccount({ password: password || undefined, confirm: confirmText.trim() });
      logout(); // clears the session and every cached query
    } catch (e) {
      setError(e?.message || "Could not delete the account. Check your password and try again.");
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-card border border-border rounded-xl p-5 flex items-center justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold">Log out</h3>
          <p className="text-xs text-muted-foreground">Sign out of SynthEdge on this device.</p>
        </div>
        <button
          type="button"
          onClick={() => logout()}
          className="flex items-center gap-2 px-4 min-h-[44px] rounded-lg border border-border text-sm font-semibold hover:bg-secondary"
        >
          <LogOut className="w-4 h-4" /> Log out
        </button>
      </div>

      <div className="bg-card border border-destructive/30 rounded-xl p-5 space-y-3">
        <div className="flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-destructive flex-shrink-0 mt-0.5" />
          <div>
            <h3 className="text-sm font-semibold text-destructive">Delete account</h3>
            <p className="text-xs text-muted-foreground mt-1">
              Permanently deletes your trades, replay sessions, rules, profile, connected broker accounts, AI chats and
              uploaded screenshots. This cannot be undone. Payment records are kept for accounting, without your name or email.
            </p>
          </div>
        </div>

        {!open ? (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="flex items-center gap-2 px-4 min-h-[44px] rounded-lg border border-destructive/40 text-destructive text-sm font-semibold hover:bg-destructive/10"
          >
            <Trash2 className="w-4 h-4" /> Delete my account…
          </button>
        ) : (
          <div className="space-y-3">
            <div>
              <Label className="text-xs text-muted-foreground">Password (leave empty if you signed in with Google)</Label>
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className="bg-secondary border-border text-sm mt-1" />
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">Type DELETE to confirm</Label>
              <Input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder="DELETE" className="bg-secondary border-border font-mono text-sm mt-1" />
            </div>
            {error && <p className="text-xs text-destructive">{error}</p>}
            <div className="flex gap-2">
              <button type="button" onClick={() => { setOpen(false); setPassword(""); setConfirmText(""); setError(""); }} className="flex-1 min-h-[44px] rounded-lg border border-border text-sm font-semibold">
                Cancel
              </button>
              <button type="button" disabled={!canDelete} onClick={handleDelete} className="flex-1 min-h-[44px] rounded-lg bg-destructive text-destructive-foreground text-sm font-semibold disabled:opacity-40">
                {busy ? "Deleting…" : "Permanently delete"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
