// Tests for the hardening pass: server-side AI plan gate + quota, account deletion, and the
// trade columns (realized_r / exit_reason / lot_size) that used to be silently dropped on save.

import { describe, it, expect } from "vitest";
import path from "node:path";
import { createFakeD1, createFakeKV, createFakeR2 } from "../../shared/src/test-utils/fakeD1";
import type { Env } from "@synthedge/shared";
import { signAccessToken, hashPassword, rateLimit, d1Run, d1First, d1All, nowIso, ulid } from "@synthedge/shared";
import worker from "./index";

const SCHEMA_PATH = path.resolve(__dirname, "../../../db/migrations");
const JWT_SECRET = "test-secret-do-not-use-in-prod";

function makeEnv(): Env & { BUCKET: ReturnType<typeof createFakeR2> } {
  return {
    DB: createFakeD1(SCHEMA_PATH),
    KV: createFakeKV(),
    BUCKET: createFakeR2(),
    JWT_SECRET,
    OPENAI_API_KEY: "test-key-never-used",
    APP_BASE_URL: "http://localhost:5173",
  } as unknown as Env & { BUCKET: ReturnType<typeof createFakeR2> };
}

interface UserOpts { status?: string; plan?: string; password?: string | null }

async function insertUser(env: Env, opts: UserOpts = {}): Promise<string> {
  const id = ulid();
  const now = nowIso();
  const hash = opts.password ? await hashPassword(opts.password) : null;
  await d1Run(
    env.DB,
    `INSERT INTO users (id, email, password_hash, role, plan, subscription_status, trial_start_date, trial_end_date, created_date, updated_date)
     VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?, ?)`,
    id, `${id}@example.com`, hash, opts.plan ?? "FREE", opts.status ?? "TRIAL",
    now, new Date(Date.now() + 7 * 864e5).toISOString(), now, now
  );
  return id;
}

const tokenFor = (id: string) => signAccessToken({ sub: id, role: "user" }, JWT_SECRET, 900);

function req(method: string, p: string, token: string | null, body?: unknown): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return new Request(`http://localhost${p}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}

async function newConversation(env: Env, token: string): Promise<string> {
  const res = await worker.fetch(req("POST", "/ai/conversations", token, { title: "t" }), env);
  return ((await res.json()) as { id: string }).id;
}

describe("AI Coach — server-side plan gate and quota", () => {
  it("rejects a user with no access (expired, free) with 402 even if the UI is bypassed", async () => {
    const env = makeEnv();
    const id = await insertUser(env, { status: "EXPIRED", plan: "FREE" });
    const token = await tokenFor(id);
    const convo = await newConversation(env, token);
    const res = await worker.fetch(req("POST", `/ai/conversations/${convo}/messages`, token, { message: "hi" }), env);
    expect(res.status).toBe(402);
  });

  it("returns 429 once the hourly cap is used up (before any model call is made)", async () => {
    const env = makeEnv();
    const id = await insertUser(env, { status: "TRIAL" }); // active trial => full access
    const token = await tokenFor(id);
    const convo = await newConversation(env, token);
    for (let i = 0; i < 40; i++) await rateLimit(env.KV, `ai-msg-hour:${id}`, 40, 3600);
    const res = await worker.fetch(req("POST", `/ai/conversations/${convo}/messages`, token, { message: "hi" }), env);
    expect(res.status).toBe(429);
  });
});

describe("AI Coach — provider failures never leak raw provider text", () => {
  it("maps an exhausted-credits 429 to a friendly message (no billing URL)", async () => {
    const { postMessage } = await import("./handlers/ai");
    const env = makeEnv();
    const id = await insertUser(env);
    const token = await tokenFor(id);
    const convo = await newConversation(env, token);
    const provider = {
      name: "fake",
      async *streamChat() {
        throw new Error('OpenAI 429: { "error": { "message": "You have no credits remaining. Add credits at https://platform.openai.com/settings/organization/billing/", "code": "credit_balance_exhausted" } }');
      },
    };
    const res = await postMessage(
      new Request("http://x", { method: "POST", body: JSON.stringify({ message: "hi" }) }),
      env, { id, role: "user" }, convo, undefined, { llmProvider: provider as never }
    );
    const text = await res.text();
    expect(text).toContain("temporarily unavailable");
    expect(text).not.toContain("platform.openai.com");
    expect(text).not.toContain("credit_balance_exhausted");
  });
});

describe("Trades — realized_r, exit_reason and lot_size are persisted", () => {
  it("round-trips the new columns on create and update", async () => {
    const env = makeEnv();
    const id = await insertUser(env);
    const token = await tokenFor(id);
    const created = await worker.fetch(
      req("POST", "/trades", token, {
        direction: "Buy", entry_price: 100, result: "Win", realized_r: 1.5, exit_reason: "SL", lot_size: 0.5, rr: 3,
      }),
      env
    );
    expect(created.ok).toBe(true);
    const trade = (await created.json()) as { id: string; realized_r: number; exit_reason: string; lot_size: number };
    expect(trade.realized_r).toBe(1.5);
    expect(trade.exit_reason).toBe("SL");
    expect(trade.lot_size).toBe(0.5);

    const patched = await worker.fetch(req("PATCH", `/trades/${trade.id}`, token, { realized_r: -1, exit_reason: "TP" }), env);
    expect(patched.status).toBe(200);
    const row = await d1First<{ realized_r: number; exit_reason: string }>(env.DB, `SELECT realized_r, exit_reason FROM trades WHERE id = ?`, trade.id);
    expect(row?.realized_r).toBe(-1);
    expect(row?.exit_reason).toBe("TP");
  });
});

describe("POST /account/delete", () => {
  async function seed(env: ReturnType<typeof makeEnv>, userId: string) {
    const now = nowIso();
    await d1Run(env.DB, `INSERT INTO trades (id, created_by_id, direction, entry_price, result, created_date, updated_date) VALUES (?, ?, 'Buy', 1, 'Win', ?, ?)`, ulid(), userId, now, now);
    await d1Run(env.DB, `INSERT INTO replay_sessions (id, created_by_id, index_name, granularity, created_date, updated_date) VALUES (?, ?, 'Volatility 75 Index', 3600, ?, ?)`, ulid(), userId, now, now);
    await d1Run(env.DB, `INSERT INTO trader_profiles (id, created_by_id, created_date, updated_date) VALUES (?, ?, ?, ?)`, ulid(), userId, now, now);
    await d1Run(env.DB, `INSERT INTO payment_records (id, created_by_id, amount, method, created_date, updated_date) VALUES (?, ?, 5, 'paynow', ?, ?)`, "pay-" + userId, userId, now, now);
    env.BUCKET.__put(`${userId}/shot1.png`, new ArrayBuffer(4));
    env.BUCKET.__put(`someone-else/shot.png`, new ArrayBuffer(4));
  }
  const count = async (env: Env, table: string, col: string, id: string) =>
    (await d1First<{ c: number }>(env.DB, `SELECT COUNT(*) AS c FROM ${table} WHERE ${col} = ?`, id))!.c;

  it("refuses a wrong password and deletes nothing", async () => {
    const env = makeEnv();
    const id = await insertUser(env, { password: "correct horse battery" });
    await seed(env, id);
    const res = await worker.fetch(req("POST", "/account/delete", await tokenFor(id), { password: "nope" }), env);
    expect(res.status).toBe(403);
    expect(await count(env, "trades", "created_by_id", id)).toBe(1);
  });

  it("deletes personal data and uploads, anonymises the user, keeps payment records and records a tombstone", async () => {
    const env = makeEnv();
    const id = await insertUser(env, { password: "correct horse battery" });
    await seed(env, id);
    const res = await worker.fetch(req("POST", "/account/delete", await tokenFor(id), { password: "correct horse battery" }), env);
    expect(res.status).toBe(200);

    expect(await count(env, "trades", "created_by_id", id)).toBe(0);
    expect(await count(env, "replay_sessions", "created_by_id", id)).toBe(0);
    expect(await count(env, "trader_profiles", "created_by_id", id)).toBe(0);
    expect(env.BUCKET.__keys()).toEqual(["someone-else/shot.png"]); // only the other user's file remains

    const user = await d1First<{ email: string; password_hash: string | null; full_name: string | null }>(env.DB, `SELECT email, password_hash, full_name FROM users WHERE id = ?`, id);
    expect(user?.email).toBe(`deleted-${id}@deleted.invalid`);
    expect(user?.password_hash).toBeNull();
    expect(user?.full_name).toBeNull();

    expect(await count(env, "payment_records", "created_by_id", id)).toBe(1); // accounting record kept
    expect(await count(env, "deleted_accounts", "user_id", id)).toBe(1);
  });

  it("requires typing DELETE for accounts that have no password (Google sign-in)", async () => {
    const env = makeEnv();
    const id = await insertUser(env, { password: null });
    const token = await tokenFor(id);
    expect((await worker.fetch(req("POST", "/account/delete", token, {}), env)).status).toBe(400);
    expect((await worker.fetch(req("POST", "/account/delete", token, { confirm: "DELETE" }), env)).status).toBe(200);
  });

  it("requires authentication", async () => {
    const env = makeEnv();
    expect((await worker.fetch(req("POST", "/account/delete", null, {}), env)).status).toBe(401);
  });
});
