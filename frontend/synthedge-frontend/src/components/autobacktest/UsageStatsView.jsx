import React from "react";
import { cn } from "@/lib/utils";

const FUNNEL_LABELS = {
  auto_backtest_run: "Ran a backtest",
  auto_backtest_trade_opened: "Opened a trade chart",
  auto_backtest_locked_click: "Tapped a Pro-locked option",
  auto_backtest_error: "Run failed",
};

function Tile({ label, value, sub = "" }) {
  return (
    <div className="rounded-xl bg-background border border-border/60 p-3">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="text-xl font-black mt-0.5">{value}</div>
      {sub && <div className="text-[11px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

function Card({ title, children }) {
  return (
    <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-3">
      <h2 className="font-bold">{title}</h2>
      {children}
    </div>
  );
}

function Bars({ rows, label = (v) => String(v ?? "n/a") }) {
  if (!rows?.length) return <p className="text-sm text-muted-foreground">No data yet.</p>;

  const max = Math.max(...rows.map((r) => r.runs), 1);

  return (
    <div className="space-y-1.5">
      {rows.map((r, i) => (
        <div key={i} className="text-sm">
          <div className="flex justify-between gap-2">
            <span className="truncate">{label(r.value)}</span>
            <span className="text-muted-foreground flex-shrink-0">
              {r.runs} runs · {r.users} {r.users === 1 ? "user" : "users"}
            </span>
          </div>
          <div className="h-1.5 rounded-full bg-muted overflow-hidden">
            <div
              className="h-full bg-primary"
              style={{ width: `${(r.runs / max) * 100}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

function PerDay({ rows }) {
  if (!rows?.length) return <p className="text-sm text-muted-foreground">No runs in this period.</p>;

  const max = Math.max(...rows.map((r) => r.runs), 1);
  const W = 600;
  const H = 110;
  const p = 6;
  const bw = (W - 2 * p) / rows.length;

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="w-full h-auto"
      role="img"
      aria-label="Backtest runs per day"
    >
      {rows.map((r, i) => {
        const h = ((H - 2 * p) * r.runs) / max;

        return (
          <rect
            key={r.day}
            x={p + i * bw + 1}
            y={H - p - h}
            width={Math.max(1, bw - 2)}
            height={h}
            fill="hsl(var(--primary))"
            rx="1"
          >
            <title>{`${r.day}: ${r.runs} runs, ${r.users} users`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

const planLabel = (v) =>
  Number(v) === 1 || v === true || v === "true" ? "Pro / trial" : "Free";

const targetLabel = (v) =>
  v === "structure"
    ? "Previous high / low"
    : typeof v === "string" && v.startsWith("fixed:")
      ? `Fixed 1:${v.slice(6)}`
      : String(v ?? "n/a");

export default function UsageStatsView({ stats, days, onDaysChange }) {
  const r = stats.results;

  const positiveShare = r.runs
    ? Math.round((r.runs_with_positive_avg_r / r.runs) * 100)
    : 0;

  const runsPerUser = stats.totals.users
    ? (stats.totals.runs / stats.totals.users).toFixed(1)
    : "0";

  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        {[7, 30, 90].map((d) => (
          <button
            key={d}
            onClick={() => onDaysChange(d)}
            className={cn(
              "h-10 px-3 rounded-lg border text-sm font-semibold",
              days === d
                ? "bg-primary text-primary-foreground border-primary"
                : "bg-background border-border text-muted-foreground"
            )}
          >
            Last {d} days
          </button>
        ))}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Tile label="Backtest runs" value={stats.totals.runs} sub="" />
        <Tile label="People who ran one" value={stats.totals.users} sub={`${runsPerUser} runs each`} />
        <Tile
          label="Average trades per run"
          value={r.mean_trades == null ? "n/a" : Math.round(r.mean_trades)}
          sub=""
        />
        <Tile
          label="Runs with a positive average"
          value={`${positiveShare}%`}
          sub={r.mean_avg_r == null ? "" : `mean ${r.mean_avg_r >= 0 ? "+" : "−"}${Math.abs(r.mean_avg_r).toFixed(2)}R`}
        />
      </div>

      <Card title="Runs per day">
        <PerDay rows={stats.runs_per_day} />
      </Card>

      <Card title="What people do">
        {stats.funnel.length ? (
          <div className="divide-y divide-border/60 text-sm">
            {stats.funnel.map((f) => (
              <div key={f.event} className="flex justify-between py-2">
                <span>{FUNNEL_LABELS[f.event] || f.event}</span>
                <span className="text-muted-foreground">
                  {f.events} times · {f.users} {f.users === 1 ? "person" : "people"}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No activity yet.</p>
        )}
      </Card>

      <Card title="Symbols"><Bars rows={stats.by_symbol} /></Card>
      <Card title="Entry timeframe">
        <Bars rows={stats.by_entry_tf} label={(v) => (v === "m5" ? "M5 entry" : "H1 entry")} />
      </Card>
      <Card title="Take profit">
        <Bars rows={stats.by_target} label={targetLabel} />
      </Card>
      <Card title="Swing size">
        <Bars rows={stats.by_swing_len} label={(v) => `${v} candles`} />
      </Card>
      <Card title="Plan">
        <Bars rows={stats.by_plan} label={planLabel} />
      </Card>

      <Card title="Most active people">
        {stats.top_users.length ? (
          <div className="divide-y divide-border/60 text-sm">
            {stats.top_users.map((u) => (
              <div key={u.email} className="flex justify-between gap-2 py-2">
                <span className="truncate">{u.email}</span>
                <span className="text-muted-foreground flex-shrink-0">
                  {u.runs} runs · {String(u.last_run).slice(0, 10)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No one yet.</p>
        )}
      </Card>
    </div>
  );
}