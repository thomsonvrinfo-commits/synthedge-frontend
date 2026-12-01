// Usage events: recording (validation + rate limit), the admin-only stats endpoint, and account deletion.

import { describe, it, expect } from "vitest";
import path from "node:path";
import { createFakeD1, createFakeKV, createFakeR2 } from "../../shared/src/test-utils/fakeD1";
import type { Env } from "@synthedge/shared";
import { signAccessToken, hashPassword, d1Run, d1First, nowIso, ulid } from "@synthedge/shared";
import worker from "./index";

const SCHEMA_PATH = path.resolve(__dirname, "../../../db/migrations");
const JWT_SECRET = "test-secret-do-not-use-in-prod";

function makeEnv(): Env {
  return { DB: createFakeD1(SCHEMA_PATH), KV: createFakeKV(), BUCKET: createFakeR2(), JWT_SECRET, APP_BASE_URL: "http://localhost:5173" } as unknown as Env;
}

async function insertUser(env: Env, opts: { role?: "user" | "admin"; password?: string } = {}): Promise<string> {
  const id = ulid();
  const now = nowIso();
  const hash = opts.password ? await hashPassword(opts.password) : null;
  await d1Run(
    env.DB,
    `INSERT INTO users (id, email, password_hash, role, plan, subscription_status, trial_start_date, trial_end_date, created_date, updated_date)
     VALUES (?, ?, ?, ?, 'FREE', 'TRIAL', ?, ?, ?, ?)`,
    id, `${id}@example.com`, hash, opts.role ?? "user", now, new Date(Date.now() + 7 * 864e5).toISOString(), now, now
  );
  return id;
}

const tokenFor = (id: string, role: "user" | "admin" = "user") => signAccessToken({ sub: id, role }, JWT_SECRET, 900);

function req(method: string, p: string, token: string | null, body?: unknown): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return new Request(`http://localhost${p}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}

const run = (props: Record<string, unknown>) => ({ event: "auto_backtest_run", props });

describe("POST /usage/events", () => {
  it("requires sign-in", async () => {
    const env = makeEnv();
    const res = await worker.fetch(req("POST", "/usage/events", null, run({})), env);
    expect(res.status).toBe(401);
  });

  it("stores an event with its props", async () => {
    const env = makeEnv();
    const id = await insertUser(env);
    const res = await worker.fetch(req("POST", "/usage/events", await tokenFor(id), run({ symbol: "Volatility 50", trades: 120 })), env);
    expect(res.status).toBe(200);
    const row = await d1First<{ event: string; props: string }>(env.DB, `SELECT event, props FROM usage_events WHERE created_by_id = ?`, id);
    expect(row?.event).toBe("auto_backtest_run");
    expect(JSON.parse(row!.props).symbol).toBe("Volatility 50");
  });

  it("rejects bad event names, non-object props and oversized props", async () => {
    const env = makeEnv();
    const t = await tokenFor(await insertUser(env));
    expect((await worker.fetch(req("POST", "/usage/events", t, { event: "Bad Name!" }), env)).status).toBe(400);
    expect((await worker.fetch(req("POST", "/usage/events", t, { event: "ok_event", props: [1, 2] }), env)).status).toBe(400);
    expect((await worker.fetch(req("POST", "/usage/events", t, { event: "ok_event", props: { x: "y".repeat(3000) } }), env)).status).toBe(413);
  });

  it("limits a user to 60 events a minute", async () => {
    const env = makeEnv();
    const t = await tokenFor(await insertUser(env));
    for (let i = 0; i < 60; i++) expect((await worker.fetch(req("POST", "/usage/events", t, run({ i })), env)).status).toBe(200);
    expect((await worker.fetch(req("POST", "/usage/events", t, run({ i: 61 })), env)).status).toBe(429);
  });
});

describe("GET /usage/stats", () => {
  it("is admin-only", async () => {
    const env = makeEnv();
    const id = await insertUser(env);
    const res = await worker.fetch(req("GET", "/usage/stats", await tokenFor(id, "user")), env);
    expect(res.status).toBe(403);
  });

  it("aggregates runs, users, settings, funnel and results", async () => {
    const env = makeEnv();
    const admin = await insertUser(env, { role: "admin" });
    const a = await insertUser(env);
    const b = await insertUser(env);
    const ta = await tokenFor(a), tb = await tokenFor(b);
    const post = (t: string, body: unknown) => worker.fetch(req("POST", "/usage/events", t, body), env);

    await post(ta, run({ symbol: "Volatility 50", entry_tf: "h1", target: "fixed:4", swing_len: 3, pro: false, trades: 100, avg_r: 0.2 }));
    await post(ta, run({ symbol: "Volatility 50", entry_tf: "h1", target: "fixed:4", swing_len: 5, pro: false, trades: 80, avg_r: -0.1 }));
    await post(tb, run({ symbol: "Volatility 75", entry_tf: "m5", target: "structure", swing_len: 3, pro: true, trades: 200, avg_r: 0.1 }));
    await post(tb, { event: "auto_backtest_trade_opened" });
    await post(ta, { event: "auto_backtest_locked_click", props: { feature: "m5_entry" } });
    await post(ta, { event: "some_other_feature" });

    const res = await worker.fetch(req("GET", "/usage/stats?days=7", await tokenFor(admin, "admin")), env);
    expect(res.status).toBe(200);
    const s: any = await res.json();
    expect(s.window_days).toBe(7);
    expect(s.totals).toEqual({ runs: 3, users: 2 });
    expect(s.by_symbol.find((r: any) => r.value === "Volatility 50").runs).toBe(2);
    expect(s.by_entry_tf.find((r: any) => r.value === "m5").users).toBe(1);
    expect(s.results.runs_with_positive_avg_r).toBe(2);
    expect(s.results.mean_trades).toBeCloseTo((100 + 80 + 200) / 3, 6);
    const f = Object.fromEntries(s.funnel.map((r: any) => [r.event, r.events]));
    expect(f.auto_backtest_run).toBe(3);
    expect(f.auto_backtest_trade_opened).toBe(1);
    expect(f.auto_backtest_locked_click).toBe(1);
    expect(f.some_other_feature).toBeUndefined(); // only auto_backtest_* events are reported
    expect(s.top_users[0].runs).toBe(2);
    expect(s.runs_per_day.length).toBe(1);
  });
});

describe("account deletion", () => {
  it("removes the user's usage events and leaves everyone else's", async () => {
    const env = makeEnv();
    const me = await insertUser(env, { password: "correct horse battery" });
    const other = await insertUser(env);
    await worker.fetch(req("POST", "/usage/events", await tokenFor(me), run({ symbol: "Volatility 50" })), env);
    await worker.fetch(req("POST", "/usage/events", await tokenFor(other), run({ symbol: "Volatility 75" })), env);
    const res = await worker.fetch(req("POST", "/account/delete", await tokenFor(me), { password: "correct horse battery" }), env);
    expect(res.status).toBe(200);
    const mine = await d1First<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM usage_events WHERE created_by_id = ?`, me);
    const theirs = await d1First<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM usage_events WHERE created_by_id = ?`, other);
    expect(mine?.n).toBe(0);
    expect(theirs?.n).toBe(1);
  });
});
