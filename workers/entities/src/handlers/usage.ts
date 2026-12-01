// /usage — first-party product analytics (see db/migrations/0006_usage_events.sql).
//   POST /usage/events   any signed-in user records one event (fire-and-forget from the app)
//   GET  /usage/stats    admin only: aggregates for the Auto-Backtest feature
import type { Env } from "@synthedge/shared";
import { jsonError, d1All, d1First, d1Run, nowIso, ulid } from "@synthedge/shared";

interface AuthedUser {
  id: string;
  role: string;
}

const EVENT_NAME = /^[a-z][a-z0-9_]{2,39}$/;
const MAX_PROPS_BYTES = 2048;
const MAX_EVENTS_PER_MINUTE = 60;
const RUN = "auto_backtest_run";

export async function postUsageEvent(request: Request, env: Env, user: AuthedUser): Promise<Response> {
  try {
    const body = await request.json<any>().catch(() => null);
    const event = body?.event;
    if (typeof event !== "string" || !EVENT_NAME.test(event)) {
      return jsonError("A valid event name is required", 400);
    }

    let propsText: string | null = null;
    if (body.props !== undefined && body.props !== null) {
      if (typeof body.props !== "object" || Array.isArray(body.props)) return jsonError("props must be an object", 400);
      propsText = JSON.stringify(body.props);
      if (new TextEncoder().encode(propsText).length > MAX_PROPS_BYTES) return jsonError("props is too large", 413);
    }

    // Cheap abuse guard: a user cannot write more than N events a minute.
    const since = new Date(Date.now() - 60_000).toISOString();
    const recent = await d1First<{ n: number }>(
      env.DB,
      `SELECT COUNT(*) AS n FROM usage_events WHERE created_by_id = ? AND created_date > ?`,
      user.id,
      since
    );
    if ((recent?.n ?? 0) >= MAX_EVENTS_PER_MINUTE) return jsonError("Too many events", 429);

    await d1Run(
      env.DB,
      `INSERT INTO usage_events (id, created_by_id, event, props, created_date) VALUES (?, ?, ?, ?, ?)`,
      ulid(),
      user.id,
      event,
      propsText,
      nowIso()
    );
    return Response.json({ ok: true });
  } catch (error: any) {
    console.error("postUsageEvent error:", error);
    return jsonError("Failed to record event", 500);
  }
}

export async function getUsageStats(env: Env, user: AuthedUser, url: URL): Promise<Response> {
  if (user.role !== "admin") return jsonError("Admin role required", 403);
  try {
    const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "30", 10) || 30, 1), 365);
    const since = new Date(Date.now() - days * 86_400_000).toISOString();

    const totals = await d1First<{ runs: number; users: number }>(
      env.DB,
      `SELECT COUNT(*) AS runs, COUNT(DISTINCT created_by_id) AS users FROM usage_events WHERE event = ? AND created_date >= ?`,
      RUN,
      since
    );

    const funnelRows = await d1All<{ event: string; events: number; users: number }>(
      env.DB,
      `SELECT event, COUNT(*) AS events, COUNT(DISTINCT created_by_id) AS users
         FROM usage_events WHERE event LIKE 'auto_backtest_%' AND created_date >= ? GROUP BY event`,
      since
    );

    const perDay = await d1All(
      env.DB,
      `SELECT substr(created_date, 1, 10) AS day, COUNT(*) AS runs, COUNT(DISTINCT created_by_id) AS users
         FROM usage_events WHERE event = ? AND created_date >= ? GROUP BY day ORDER BY day`,
      RUN,
      since
    );

    // Distribution of one setting across runs. `field` comes from a fixed list below, never from the request.
    const dist = (field: string) =>
      d1All(
        env.DB,
        `SELECT json_extract(props, '$.${field}') AS value, COUNT(*) AS runs, COUNT(DISTINCT created_by_id) AS users
           FROM usage_events WHERE event = ? AND created_date >= ? GROUP BY value ORDER BY runs DESC LIMIT 20`,
        RUN,
        since
      );

    const topUsers = await d1All(
      env.DB,
      `SELECT u.email AS email, COUNT(*) AS runs, MAX(e.created_date) AS last_run
         FROM usage_events e JOIN users u ON u.id = e.created_by_id
        WHERE e.event = ? AND e.created_date >= ? GROUP BY e.created_by_id ORDER BY runs DESC LIMIT 25`,
      RUN,
      since
    );

    const results = await d1First<{ runs: number; positive: number; avg_r: number | null; avg_trades: number | null }>(
      env.DB,
      `SELECT COUNT(*) AS runs,
              SUM(CASE WHEN json_extract(props, '$.avg_r') > 0 THEN 1 ELSE 0 END) AS positive,
              AVG(json_extract(props, '$.avg_r')) AS avg_r,
              AVG(json_extract(props, '$.trades')) AS avg_trades
         FROM usage_events WHERE event = ? AND created_date >= ?`,
      RUN,
      since
    );

    return Response.json({
      window_days: days,
      totals: { runs: totals?.runs ?? 0, users: totals?.users ?? 0 },
      funnel: funnelRows,
      runs_per_day: perDay,
      by_symbol: await dist("symbol"),
      by_entry_tf: await dist("entry_tf"),
      by_target: await dist("target"),
      by_swing_len: await dist("swing_len"),
      by_plan: await dist("pro"),
      results: {
        runs: results?.runs ?? 0,
        runs_with_positive_avg_r: results?.positive ?? 0,
        mean_avg_r: results?.avg_r ?? null,
        mean_trades: results?.avg_trades ?? null,
      },
      top_users: topUsers,
    });
  } catch (error: any) {
    console.error("getUsageStats error:", error);
    return jsonError("Failed to load usage stats", 500);
  }
}
