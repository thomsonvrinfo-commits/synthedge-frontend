import React, { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  LayoutDashboard, BookOpen, PlayCircle, Brain, Sparkles,
  ChevronLeft, ChevronRight, LogOut,
  Settings, Crown, Plus, BarChart3, MoreHorizontal
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/context/AuthContext";
import { cn, getDisplayName } from "@/lib/utils";
import ThemeToggle from "@/components/ThemeToggle";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useIsMobile } from "@/hooks/use-mobile";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";

const navItems = [
  { path: "/", icon: LayoutDashboard, label: "Dashboard" },
  { path: "/journal", icon: BookOpen, label: "Journal" },
  { path: "/backtest", icon: PlayCircle, label: "Replay" },
  { path: "/coach", icon: Sparkles, label: "Coach" },
  { path: "/assistant", icon: Brain, label: "Insights" },
  { path: "/settings", icon: Settings, label: "Settings" },
  { path: "/performance", icon: BarChart3, label: "Performance" },
];

// Mobile bottom bar: 4 primary tabs + "More". Seven tabs at 52px each (364px) do not fit a 360px phone,
// and the old bar had no way to reach Logout, the theme toggle or Upgrade (they only existed in the
// desktop sidebar block).
const MOBILE_PRIMARY_PATHS = ["/", "/journal", "/backtest", "/coach"];
const mobilePrimary = navItems.filter(i => MOBILE_PRIMARY_PATHS.includes(i.path));
const mobileMore = navItems.filter(i => !MOBILE_PRIMARY_PATHS.includes(i.path));

export default function Sidebar() {
  const location = useLocation();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const isMobile = useIsMobile();
  const { user, profile } = useCurrentUser();
  const { logout } = useAuth();

  const handleLogout = () => {
    // AuthContext.logout() already clears all cached queries (so the next
    // account doesn't see the previous user's trades/sessions/profile data)
    // and clears the auth token — no need to duplicate that here.
    logout();
  };

  const NavContent = () => (
    <div className="flex flex-col h-full">
      {/* Logo */}
      <div className={cn("p-4 flex items-center gap-3 border-b border-sidebar-border", collapsed ? "justify-center" : "")}>
        <img
          src="/synthedge-logo.png"
          alt="SynthEdge"
          className="w-8 h-8 rounded-lg object-cover flex-shrink-0"
        />
        {!collapsed && (
          <div>
            <h1 className="text-sm font-bold text-sidebar-foreground tracking-tight leading-none">SynthEdge</h1>
            <p className="text-[11px] text-muted-foreground mt-0.5">Trade Less. Trade Better.</p>
          </div>
        )}
      </div>

      {/* Nav Links */}
      <nav className="flex-1 p-3 space-y-0.5 overflow-y-auto">
        {navItems.map((item) => {
          const isActive = location.pathname === item.path;
          return (
            <Link
              key={item.path}
              to={item.path}
              onClick={() => setMobileOpen(false)}
              className={cn(
                "flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-all duration-150",
                isActive
                  ? "bg-primary/10 text-primary"
                  : "text-sidebar-foreground/70 hover:text-sidebar-foreground hover:bg-sidebar-accent"
              )}
            >
              <item.icon className={cn("flex-shrink-0", collapsed ? "w-5 h-5" : "w-4 h-4", isActive ? "text-primary" : "")} />
              {!collapsed && <span>{item.label}</span>}
            </Link>
          );
        })}
      </nav>

      {/* Log Trade CTA */}
      {!collapsed && (
        <div className="px-3 pb-2">
          <Link to="/journal" onClick={() => setMobileOpen(false)}>
            <Button className="w-full gap-2 h-9 text-sm font-semibold" size="sm">
              <Plus className="w-4 h-4" />
              Log Trade
            </Button>
          </Link>
        </div>
      )}

      {/* Upgrade */}
      <div className="px-3 pb-1">
        <Link
          to="/pricing"
          onClick={() => setMobileOpen(false)}
          className={cn(
            "flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-all duration-150",
            "text-warning hover:text-warning/90 hover:bg-warning/10"
          )}
        >
          <Crown className={cn("flex-shrink-0", collapsed ? "w-5 h-5" : "w-4 h-4")} />
          {!collapsed && <span>Upgrade</span>}
        </Link>
      </div>

      {/* Bottom: user profile + theme + logout */}
      <div className="p-3 border-t border-sidebar-border space-y-1">
        {!collapsed && user && (
          <div className="flex items-center gap-2.5 px-2 py-2 mb-1">
            <div className="w-7 h-7 rounded-full bg-primary/20 flex items-center justify-center flex-shrink-0">
              <span className="text-primary text-xs font-bold">
                {(profile?.display_name || getDisplayName(user)).charAt(0).toUpperCase()}
              </span>
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-sidebar-foreground truncate">
                {profile?.display_name || getDisplayName(user, { firstNameOnly: false })}
              </p>
              <p className="text-[11px] text-muted-foreground">Elite Trader</p>
            </div>
          </div>
        )}
        <ThemeToggle className={cn("w-full text-xs", collapsed ? "justify-center px-2" : "justify-start")} />
        <button
          onClick={handleLogout}
          className="flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-muted-foreground hover:text-foreground hover:bg-sidebar-accent w-full transition-colors"
        >
          <LogOut className={cn("flex-shrink-0", collapsed ? "w-5 h-5" : "w-4 h-4")} />
          {!collapsed && <span>Logout</span>}
        </button>
      </div>
    </div>
  );

  // ── Mobile: bottom tab bar ────────────────────────────────────────────────
  // Hidden inside the chart/replay workspace — that screen has its own
  // playback bar, and stacking both bars eats vertical space candles need.
  const hideOnMobile = location.pathname.startsWith("/backtest/replay");

  if (isMobile && hideOnMobile) return null;

  if (isMobile) {
    const moreActive = mobileMore.some(i => i.path === location.pathname) || location.pathname === "/pricing";
    const tabClass = (active) => cn(
      "flex flex-col items-center justify-center gap-0.5 py-2 px-2 rounded-lg transition-all flex-1 min-h-[52px]",
      active ? "text-primary" : "text-muted-foreground"
    );
    const displayName = profile?.display_name || (user ? getDisplayName(user, { firstNameOnly: false }) : "");
    return (
      <>
        <nav className="fixed bottom-0 left-0 right-0 z-50 bg-card border-t border-border flex items-center justify-around px-1 pb-safe"
             style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}>
          {mobilePrimary.map((item) => (
            <Link key={item.path} to={item.path} className={tabClass(location.pathname === item.path)}>
              <item.icon className="w-5 h-5" />
              <span className="text-[11px] font-medium leading-none">{item.label}</span>
            </Link>
          ))}
          <button type="button" onClick={() => setMoreOpen(true)} className={tabClass(moreActive)} aria-label="More">
            <MoreHorizontal className="w-5 h-5" />
            <span className="text-[11px] font-medium leading-none">More</span>
          </button>
        </nav>

        <Sheet open={moreOpen} onOpenChange={(o) => { setMoreOpen(o); if (!o) setConfirmingLogout(false); }}>
          <SheetContent side="bottom" className="rounded-t-2xl px-4 pt-4" style={{ paddingBottom: "calc(1rem + env(safe-area-inset-bottom, 0px))" }}>
            <SheetHeader className="text-left">
              <SheetTitle className="sr-only">More</SheetTitle>
            </SheetHeader>

            {user && (
              <div className="flex items-center gap-3 pb-3 mb-2 border-b border-border">
                <div className="w-10 h-10 rounded-full bg-primary/20 flex items-center justify-center flex-shrink-0">
                  <span className="text-primary text-sm font-bold">{displayName.charAt(0).toUpperCase()}</span>
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold truncate">{displayName}</p>
                  <p className="text-xs text-muted-foreground">Elite Trader</p>
                </div>
              </div>
            )}

            <div className="space-y-1">
              {mobileMore.map((item) => (
                <Link
                  key={item.path}
                  to={item.path}
                  onClick={() => setMoreOpen(false)}
                  className={cn(
                    "flex items-center gap-3 px-3 min-h-[48px] rounded-lg text-sm font-medium",
                    location.pathname === item.path ? "bg-primary/10 text-primary" : "hover:bg-secondary"
                  )}
                >
                  <item.icon className="w-5 h-5" />
                  {item.label}
                </Link>
              ))}
              <Link
                to="/pricing"
                onClick={() => setMoreOpen(false)}
                className="flex items-center gap-3 px-3 min-h-[48px] rounded-lg text-sm font-medium text-warning hover:bg-warning/10"
              >
                <Crown className="w-5 h-5" />
                Upgrade
              </Link>
              <div className="px-1 py-1">
                <ThemeToggle className="w-full justify-start text-sm min-h-[44px]" />
              </div>

              {/* Logout — two taps so it can't be hit by accident */}
              {!confirmingLogout ? (
                <button
                  type="button"
                  onClick={() => setConfirmingLogout(true)}
                  className="flex items-center gap-3 px-3 min-h-[48px] rounded-lg text-sm font-medium text-destructive hover:bg-destructive/10 w-full"
                >
                  <LogOut className="w-5 h-5" />
                  Log out
                </button>
              ) : (
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setConfirmingLogout(false)}
                    className="flex-1 min-h-[48px] rounded-lg border border-border text-sm font-semibold"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => { setMoreOpen(false); handleLogout(); }}
                    className="flex-1 min-h-[48px] rounded-lg bg-destructive text-destructive-foreground text-sm font-semibold"
                  >
                    Confirm log out
                  </button>
                </div>
              )}
            </div>
          </SheetContent>
        </Sheet>
      </>
    );
  }

  // ── Desktop: sidebar ──────────────────────────────────────────────────────
  return (
    <aside
      className={cn(
        "hidden lg:flex flex-col h-screen bg-sidebar border-r border-sidebar-border transition-all duration-300 flex-shrink-0 relative",
        collapsed ? "w-[60px]" : "w-56"
      )}
    >
      <NavContent />
      <button
        onClick={() => setCollapsed(!collapsed)}
        className="absolute bottom-24 -right-3 w-6 h-6 rounded-full bg-card border border-border flex items-center justify-center hover:bg-accent transition-colors z-10"
      >
        {collapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronLeft className="w-3 h-3" />}
      </button>
    </aside>
  );
}