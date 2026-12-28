// DB-backed tests for the "truthful sync" behaviour: upsert rules, incremental
// windows, throttling, the daily job, rate limits and the per-account lease.
// Real SQL against the real migrations (fakeD1); only the broker network clients are fakes.

import { describe, it, expect, beforeEach } from "vitest";
import path from "node:path";
import { createFakeD1, createFakeKV } from "../../shared/src/test-utils/fakeD1";
import type { Env } from "@synthedge/shared";
import { d1First, d1Run, d1All, nowIso, ulid } from "@synthedge/shared";
import { encryptToken } from "./broker/crypto";
import type { DerivClient, DerivContract } from "./broker/derivClient";
import type { MetaApiClient } from "./broker/metaApiClient";
import { syncUserConnections, selectDueConnections, runDailyBrokerJob, type BrokerConnectionRow, type SyncDeps } from "./broker/sync";

const SCHEMA_PATH = path.resolve(__dirname, "../../../db/migrations");
const BROKER_ENC_KEY = Buffer.alloc(32, 7).toString("base64");

function makeEnv(): Env {
  return { DB: createFakeD1(SCHEMA_PATH), KV: createFakeKV(), JWT_SECRET: "x", APP_BASE_URL: "http://x", BROKER_ENC_KEY } as Env;
}

async function insertUser(env: Env): Promise<string> {
  const id = ulid();
  const now = nowIso();
  await d1Run(
    env.DB,
    `INSERT INTO users (id, email, password_hash, role, plan, subscription_status, created_date, updated_date)
     VALUES (?, ?, NULL, 'user', 'FREE', 'TRIAL', ?, ?)`,
    id, `${id}@example.com`, now, now
  );
  return id;
}

async function insertDerivConn(env: Env, userId: string, over: Record<string, unknown> = {}): Promise<BrokerConnectionRow> {
  const id = ulid();
  const now = nowIso();
  const enc = await encryptToken(env, "pat-token");
  await d1Run(
    env.DB,
    `INSERT INTO broker_connections (id, created_by_id, broker, account_id, account_type, status, connected_at, display_name, encrypted_token, last_synced_at, next_retry_at, created_date, updated_date)
     VALUES (?, ?, 'deriv', ?, 'live', ?, ?, 'CR1', ?, ?, ?, ?, ?)`,
    id, userId, (over.account_id as string) ?? "CR1", (over.status as string) ?? "connected", now, enc,
    (over.last_synced_at as string | null) ?? null, (over.next_retry_at as string | null) ?? null,
    now, now
  );
  return (await d1First<BrokerConnectionRow>(env.DB, `SELECT * FROM broker_connections WHERE id = ?`, id))!;
}

const contract = (id: number, buy: number, sell: number, over: Partial<DerivContract> = {}): DerivContract => ({
  contract_id: String(id), transaction_id: null, symbol: "R_10", contract_type: "CALL", buy_price: buy, sell_price: sell,
  payout: null, purchase_time: 1_700_000_000 + id, sell_time: 1_700_000_100 + id, currency: "USD",
  entry_spot: 100, exit_spot: 101, detail_fetched: true, raw: {}, ...over,
});

interface Calls { since: number[]; detailLimit: number[]; wanted: string[][] }
function fakeDeriv(contracts: DerivContract[], calls?: Calls): DerivClient {
  return {
    listAccounts: async () => [{ account_id: "CR1", is_virtual: false }],
    fetchClosedContracts: async (_t, _a, since, _until, opts) => {
      calls?.since.push(since);
      calls?.detailLimit.push(opts.detailLimit);
      calls?.wanted.push(contracts.filter((c) => (opts.wantDetail ? opts.wantDetail(c.contract_id) : true)).map((c) => c.contract_id));
      // behave like the real client: no detail when detailLimit is 0
      return contracts.map((c) => (opts.detailLimit === 0 ? { ...c, detail_fetched: false, entry_spot: null, exit_spot: null } : c));
    },
  };
}
const noMeta: MetaApiClient | null = null;
const deps = (client: DerivClient, extra: Partial<SyncDeps> = {}): SyncDeps => ({ derivClient: client, metaApiClient: noMeta, force: true, ...extra });

describe("sync persistence rules", () => {
  let env: Env;
  let userId: string;
  beforeEach(async () => { env = makeEnv(); userId = await insertUser(env); });

  it("writes correct P&L, symbol and spots, and re-syncing never duplicates", async () => {
    await insertDerivConn(env, userId);
    const client = fakeDeriv([contract(1, 10, 14.5), contract(2, 10, 0, { contract_type: "PUT", symbol: "R_50" })]);
    const first = await syncUserConnections(env, userId, deps(client));
    expect(first[0]).toMatchObject({ synced: 2, partial: 0 });
    const rows = await d1All<any>(env.DB, `SELECT * FROM broker_trades ORDER BY broker_trade_id`);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ pnl: 4.5, result: "win", symbol: "R_10", entry_price: 100, exit_price: 101, data_quality: "verified", stake: 10, source: "auto" });
    expect(rows[1]).toMatchObject({ pnl: -10, result: "loss", symbol: "R_50", side: "sell" });
    const second = await syncUserConnections(env, userId, deps(client));
    expect(second[0]!.synced).toBe(0);
    expect(await d1All(env.DB, `SELECT id FROM broker_trades`)).toHaveLength(2);
  });

  it("never touches the user's note / emotion tag, and never rewrites a verified row", async () => {
    await insertDerivConn(env, userId);
    await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 14)])));
    await d1Run(env.DB, `UPDATE broker_trades SET note = 'faded the break', emotion_tag = 'calm', r_multiple = 2`);
    // broker later "reports" different numbers + only a partial row: must be ignored for a verified row
    await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 99, { detail_fetched: false })]), { detailLimit: 0 }));
    const row = await d1First<any>(env.DB, `SELECT * FROM broker_trades`);
    expect(row).toMatchObject({ note: "faded the break", emotion_tag: "calm", r_multiple: 2, pnl: 4, data_quality: "verified" });
  });

  it("upgrades a 'partial' row to verified once detail arrives, keeping the user's note", async () => {
    await insertDerivConn(env, userId);
    // run 1: detail lookups disabled -> partial, prices NULL
    await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 14)]), { detailLimit: 0 }));
    let row = await d1First<any>(env.DB, `SELECT * FROM broker_trades`);
    expect(row).toMatchObject({ data_quality: "partial", entry_price: null, exit_price: null, pnl: 4 });
    await d1Run(env.DB, `UPDATE broker_trades SET note = 'keep me'`);
    // run 2: detail available
    const r = await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 14)])));
    expect(r[0]!.updated).toBe(1);
    row = await d1First<any>(env.DB, `SELECT * FROM broker_trades`);
    expect(row).toMatchObject({ data_quality: "verified", entry_price: 100, exit_price: 101, note: "keep me" });
  });

  it("repairs legacy rows written by the old sync (wrong P&L) and reaches back to find them", async () => {
    const conn = await insertDerivConn(env, userId, { last_synced_at: new Date().toISOString() });
    const closedSec = Math.floor(Date.now() / 1000) - 40 * 86400;
    await d1Run(
      env.DB,
      `INSERT INTO broker_trades (id, created_by_id, broker, account_id, account_type, broker_trade_id, symbol, side, pnl, result, closed_at, created_date, updated_date)
       VALUES ('old', ?, 'deriv', 'CR1', 'live', '1', 'UNKNOWN', 'buy', 0, 'breakeven', ?, ?, ?)`,
      userId, new Date(closedSec * 1000).toISOString(), nowIso(), nowIso()
    );
    const calls: Calls = { since: [], detailLimit: [], wanted: [] };
    await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 14.5, { sell_time: closedSec })], calls)));
    expect(calls.since[0]!).toBeLessThanOrEqual(closedSec); // window reached back to the legacy row
    const row = await d1First<any>(env.DB, `SELECT * FROM broker_trades WHERE id = 'old'`);
    expect(row).toMatchObject({ pnl: 4.5, symbol: "R_10", result: "win", data_quality: "verified" });
    expect(conn.id).toBeTruthy();
  });

  it("only asks for detail on contracts that are not already verified, and caps lookups", async () => {
    await insertDerivConn(env, userId);
    await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 14)])));
    const calls: Calls = { since: [], detailLimit: [], wanted: [] };
    await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 14), contract(2, 5, 6)], calls), { detailLimit: 25 }));
    expect(calls.wanted[0]).toEqual(["2"]); // 1 is already verified
    expect(calls.detailLimit[0]).toBe(25);
  });

  it("uses the last sync as a cursor (minus an overlap) rather than refetching everything", async () => {
    const cursor = new Date(Date.now() - 3600_000).toISOString();
    await insertDerivConn(env, userId, { last_synced_at: cursor });
    const calls: Calls = { since: [], detailLimit: [], wanted: [] };
    await syncUserConnections(env, userId, deps(fakeDeriv([], calls)));
    const expected = Math.floor(Date.parse(cursor) / 1000) - 2 * 86400;
    expect(calls.since[0]).toBe(expected);
  });

  it("an app-open sync (not forced) is skipped when the account synced minutes ago, with no broker call", async () => {
    await insertDerivConn(env, userId, { last_synced_at: new Date(Date.now() - 60_000).toISOString() });
    const calls: Calls = { since: [], detailLimit: [], wanted: [] };
    const r = await syncUserConnections(env, userId, deps(fakeDeriv([], calls), { force: false }));
    expect(r[0]).toMatchObject({ skipped: "recent", synced: 0 });
    expect(calls.since).toHaveLength(0);
  });

  it("a successful sync clears failure state", async () => {
    await insertDerivConn(env, userId);
    await d1Run(env.DB, `UPDATE broker_connections SET consecutive_failures = 2, next_retry_at = '2000-01-01T00:00:00.000Z', last_error = 'x'`);
    await syncUserConnections(env, userId, deps(fakeDeriv([])));
    const c = await d1First<any>(env.DB, `SELECT * FROM broker_connections`);
    expect(c).toMatchObject({ consecutive_failures: 0, next_retry_at: null, last_error: null, status: "connected" });
  });
});

describe("MT5 legacy upgrade", () => {
  it("reaches back to re-read legacy MT5 rows and upgrades them", async () => {
    const env = makeEnv();
    const userId = await insertUser(env);
    const id = ulid();
    const now = nowIso();
    await d1Run(env.DB, `INSERT INTO broker_connections (id, created_by_id, broker, account_id, account_type, status, connected_at, display_name, metaapi_account_id, last_synced_at, created_date, updated_date)
      VALUES (?, ?, 'mt5_exness', '777', 'live', 'connected', ?, '777', 'meta-1', ?, ?, ?)`, id, userId, now, now, now, now);
    const closed = new Date(Date.now() - 20 * 86400_000);
    await d1Run(env.DB, `INSERT INTO broker_trades (id, created_by_id, broker, account_id, account_type, broker_trade_id, symbol, side, pnl, result, closed_at, created_date, updated_date)
      VALUES ('o', ?, 'mt5_exness', '777', 'live', 'p1', 'EURUSD', 'buy', 0, 'breakeven', ?, ?, ?)`, userId, closed.toISOString(), now, now);
    let askedFrom: Date | null = null;
    const meta = {
      getAccountInfo: async () => ({ currency: "USD" }),
      getHistoryDeals: async (_a: string, from: Date) => {
        askedFrom = from;
        return [
          { positionId: "p1", entryType: "DEAL_ENTRY_IN", type: "DEAL_TYPE_BUY", time: new Date(closed.getTime() - 3600_000).toISOString(), volume: 1, price: 1.1, symbol: "EURUSD" },
          { positionId: "p1", entryType: "DEAL_ENTRY_OUT", type: "DEAL_TYPE_SELL", time: closed.toISOString(), volume: 1, price: 1.2, profit: 42 },
        ];
      },
    } as unknown as MetaApiClient;
    await syncUserConnections(env, userId, { derivClient: fakeDeriv([]), metaApiClient: meta, force: true });
    expect(askedFrom!.getTime()).toBeLessThan(closed.getTime());
    expect(await d1First<any>(env.DB, `SELECT pnl, data_quality, entry_price FROM broker_trades WHERE id = 'o'`)).toMatchObject({ pnl: 42, data_quality: "verified", entry_price: 1.1 });
  });
});

describe("daily job", () => {
  let env: Env;
  let userId: string;
  beforeEach(async () => { env = makeEnv(); userId = await insertUser(env); });

  it("only picks connections not synced in ~20h, not in backoff, within the budget", async () => {
    const old = new Date(Date.now() - 25 * 3600_000).toISOString();
    const fresh = new Date(Date.now() - 3600_000).toISOString();
    await insertDerivConn(env, userId, { account_id: "A", last_synced_at: old });
    await insertDerivConn(env, userId, { account_id: "B", last_synced_at: fresh });
    await insertDerivConn(env, userId, { account_id: "C", last_synced_at: old, next_retry_at: new Date(Date.now() + 3600_000).toISOString() });
    await insertDerivConn(env, userId, { account_id: "D", last_synced_at: null });
    await insertDerivConn(env, userId, { account_id: "E", status: "error", last_synced_at: old });
    const due = await selectDueConnections(env, 10);
    expect(due.map((c) => c.account_id).sort()).toEqual(["A", "D"]);
    expect(await selectDueConnections(env, 1)).toHaveLength(1);
  });

  it("syncs only due accounts, one run at a time, within the budget", async () => {
    await insertDerivConn(env, userId, { last_synced_at: new Date(Date.now() - 30 * 3600_000).toISOString() });
    const c = contract(1, 10, 14, { sell_time: Math.floor(Date.now() / 1000) - 600 });
    const out = await runDailyBrokerJob(env, deps(fakeDeriv([c]), { force: false }), 2);
    expect(out).toHaveLength(1);
    expect(out[0]!.synced).toBe(1);
    // nothing is due on the next tick: the account was just synced
    expect(await runDailyBrokerJob(env, deps(fakeDeriv([c]), { force: false }), 2)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Rate limits, locking, cooldown and pacing
// ---------------------------------------------------------------------------------------------
import { DerivRateLimitError } from "./broker/derivClient";

describe("rate limits, lease and pacing", () => {
  let env: Env;
  let userId: string;
  beforeEach(async () => { env = makeEnv(); userId = await insertUser(env); });

  const limited = (retryAfter: number | null): DerivClient => ({
    listAccounts: async () => [],
    fetchClosedContracts: async () => { throw new DerivRateLimitError("rate limited", retryAfter); },
  });
  const state = () => d1First<any>(env.DB, `SELECT status, consecutive_failures, next_retry_at, last_error FROM broker_connections`);

  it("a 429 keeps the account 'connected' and waits at least as long as Retry-After", async () => {
    await insertDerivConn(env, userId);
    const before = Date.now();
    const r = await syncUserConnections(env, userId, deps(limited(900)));
    expect(r[0]!.error).toContain("rate limited");
    const s = await state();
    expect(s.status).toBe("connected");
    expect(s.consecutive_failures).toBe(1);
    expect(Date.parse(s.next_retry_at) - before).toBeGreaterThanOrEqual(899_000);
  });

  it("repeated 429s never turn the account into 'error'", async () => {
    await insertDerivConn(env, userId);
    for (let i = 0; i < 6; i++) {
      await d1Run(env.DB, `UPDATE broker_connections SET next_retry_at = NULL`);
      await syncUserConnections(env, userId, deps(limited(null)));
    }
    const s = await state();
    expect(s.consecutive_failures).toBe(6);
    expect(s.status).toBe("connected");
  });

  it("while in backoff, even a forced 'Sync now' does not call Deriv, and reports when it will retry", async () => {
    await insertDerivConn(env, userId);
    await syncUserConnections(env, userId, deps(limited(600)));
    const calls: Calls = { since: [], detailLimit: [], wanted: [] };
    const r = await syncUserConnections(env, userId, deps(fakeDeriv([], calls), { force: true }));
    expect(r[0]).toMatchObject({ skipped: "backoff", synced: 0 });
    expect(r[0]!.retry_at).toBeTruthy();
    expect(calls.since).toHaveLength(0);
  });

  it("recovers: once the wait has passed, the next sync succeeds and clears the backoff", async () => {
    await insertDerivConn(env, userId);
    await syncUserConnections(env, userId, deps(limited(60)));
    await d1Run(env.DB, `UPDATE broker_connections SET next_retry_at = '2000-01-01T00:00:00.000Z'`);
    const r = await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 14)])));
    expect(r[0]).toMatchObject({ synced: 1 });
    expect(await state()).toMatchObject({ status: "connected", consecutive_failures: 0, next_retry_at: null, last_error: null });
  });

  it("two simultaneous syncs of the same account call Deriv ONCE; the other is told it is busy", async () => {
    await insertDerivConn(env, userId);
    let hits = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow: DerivClient = {
      listAccounts: async () => [],
      fetchClosedContracts: async () => { hits++; await gate; return [contract(1, 10, 14)]; },
    };
    const first = syncUserConnections(env, userId, deps(slow));
    await new Promise((r) => setTimeout(r, 20)); // let the first take the lease
    const second = await syncUserConnections(env, userId, deps(slow));
    expect(second[0]).toMatchObject({ skipped: "busy", synced: 0 });
    release();
    const done = await first;
    expect(done[0]).toMatchObject({ synced: 1 });
    expect(hits).toBe(1);
  });

  it("the lease is released after a sync (even a failed one), so the next sync can run", async () => {
    await insertDerivConn(env, userId);
    await syncUserConnections(env, userId, deps(limited(null)));
    expect((await d1First<any>(env.DB, `SELECT sync_lock_until FROM broker_connections`)).sync_lock_until).toBeNull();
  });

  it("cooldown: right after a sync the account refuses another for cooldownMs", async () => {
    await insertDerivConn(env, userId);
    await syncUserConnections(env, userId, deps(fakeDeriv([]), { cooldownMs: 60_000 }));
    const calls: Calls = { since: [], detailLimit: [], wanted: [] };
    const again = await syncUserConnections(env, userId, deps(fakeDeriv([], calls), { cooldownMs: 60_000 }));
    expect(again[0]).toMatchObject({ skipped: "busy" });
    expect(calls.since).toHaveLength(0);
  });

  it("an expired lease (crashed sync) can be taken over", async () => {
    await insertDerivConn(env, userId);
    await d1Run(env.DB, `UPDATE broker_connections SET sync_lock_until = '2000-01-01T00:00:00.000Z'`);
    const r = await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 14)])));
    expect(r[0]).toMatchObject({ synced: 1 });
  });

  it("accounts are synced one at a time with a pause BETWEEN them (not after the last)", async () => {
    await insertDerivConn(env, userId, { account_id: "A" });
    await insertDerivConn(env, userId, { account_id: "B" });
    const order: string[] = [];
    const sleeps: number[] = [];
    const client: DerivClient = {
      listAccounts: async () => [],
      fetchClosedContracts: async (_t, acct) => { order.push(`start-${acct}`); await new Promise((r) => setTimeout(r, 10)); order.push(`end-${acct}`); return []; },
    };
    await syncUserConnections(env, userId, deps(client, { paceMs: 1000, sleep: async (ms) => { sleeps.push(ms); } }));
    expect(order[0]!.startsWith("start-") && order[1]!.startsWith("end-")).toBe(true); // never overlapping
    expect(order).toHaveLength(4);
    expect(sleeps).toEqual([1000]);
  });

  it("works unchanged when migration 0009 has not been applied yet (runs unlocked instead of failing)", async () => {
    await insertDerivConn(env, userId);
    const realPrepare = env.DB.prepare.bind(env.DB);
    (env.DB as any).prepare = (q: string) => {
      if (q.includes("sync_lock_until")) throw new Error("no such column: sync_lock_until");
      return realPrepare(q);
    };
    const r = await syncUserConnections(env, userId, deps(fakeDeriv([contract(1, 10, 14)])));
    expect(r[0]).toMatchObject({ synced: 1 });
  });
});
