// Broker -> Journal bridge: every verified broker trade becomes a normal Journal entry, automatically.

import { describe, it, expect, beforeEach } from "vitest";
import path from "node:path";
import { createFakeD1, createFakeKV } from "../../shared/src/test-utils/fakeD1";
import type { Env } from "@synthedge/shared";
import { d1First, d1Run, d1All, nowIso, ulid } from "@synthedge/shared";
import { encryptToken } from "./broker/crypto";
import type { DerivClient, DerivContract } from "./broker/derivClient";
import type { MetaApiClient } from "./broker/metaApiClient";
import { syncUserConnections, type BrokerConnectionRow, type SyncDeps } from "./broker/sync";
import { bridgeBrokerTrades } from "./broker/journal";

const SCHEMA_PATH = path.resolve(__dirname, "../../../db/migrations");
const BROKER_ENC_KEY = Buffer.alloc(32, 7).toString("base64");

const makeEnv = (): Env => ({ DB: createFakeD1(SCHEMA_PATH), KV: createFakeKV(), JWT_SECRET: "x", APP_BASE_URL: "http://x", BROKER_ENC_KEY } as Env);

async function insertUser(env: Env): Promise<string> {
  const id = ulid(); const now = nowIso();
  await d1Run(env.DB, `INSERT INTO users (id, email, password_hash, role, plan, subscription_status, created_date, updated_date) VALUES (?, ?, NULL, 'user', 'FREE', 'TRIAL', ?, ?)`, id, `${id}@example.com`, now, now);
  return id;
}

async function insertConn(env: Env, userId: string, over: { broker?: string; account_id?: string; account_type?: string } = {}): Promise<BrokerConnectionRow> {
  const id = ulid(); const now = nowIso();
  const broker = over.broker ?? "deriv";
  const enc = await encryptToken(env, "pat");
  await d1Run(env.DB,
    `INSERT INTO broker_connections (id, created_by_id, broker, account_id, account_type, status, connected_at, display_name, encrypted_token, metaapi_account_id, created_date, updated_date)
     VALUES (?, ?, ?, ?, ?, 'connected', ?, 'x', ?, ?, ?, ?)`,
    id, userId, broker, over.account_id ?? "CR1", over.account_type ?? "live", now, broker === "deriv" ? enc : null, broker === "mt5_exness" ? "meta-1" : null, now, now);
  return (await d1First<BrokerConnectionRow>(env.DB, `SELECT * FROM broker_connections WHERE id = ?`, id))!;
}

const contract = (id: number, buy: number, sell: number, over: Partial<DerivContract> = {}): DerivContract => ({
  contract_id: String(id), transaction_id: null, symbol: "R_10", contract_type: "CALL", buy_price: buy, sell_price: sell,
  payout: null, purchase_time: 1_700_000_000 + id, sell_time: 1_700_000_100 + id, currency: "USD",
  entry_spot: 6543.21, exit_spot: 6550, detail_fetched: true, raw: {}, ...over,
});
const deriv = (contracts: DerivContract[], detailLimitRespected = true): DerivClient => ({
  listAccounts: async () => [],
  fetchClosedContracts: async (_t, _a, _s, _u, opts) =>
    contracts.map((c) => (detailLimitRespected && opts.detailLimit === 0 ? { ...c, detail_fetched: false, entry_spot: null, exit_spot: null } : c)),
});
const deps = (client: DerivClient, extra: Partial<SyncDeps> = {}): SyncDeps => ({ derivClient: client, metaApiClient: null, force: true, ...extra });

describe("broker trades become Journal entries automatically", () => {
  let env: Env; let userId: string;
  beforeEach(async () => { env = makeEnv(); userId = await insertUser(env); });
  const journal = () => d1All<any>(env.DB, `SELECT * FROM trades ORDER BY created_date`);

  it("a synced LIVE Deriv trade appears in the Journal with the right dataset, fields and time", async () => {
    await insertConn(env, userId, { account_type: "live" });
    const r = await syncUserConnections(env, userId, deps(deriv([contract(1, 10, 14.5)])));
    expect(r[0]).toMatchObject({ synced: 1, journaled: 1 });
    const [t] = await journal();
    expect(t).toMatchObject({
      created_by_id: userId, symbol: "R_10", direction: "Buy", entry_price: 6543.21, exit_price: 6550,
      stake: 10, lot_size: null, result: "Win", pl: 4.5, profit_loss: 4.5, dataset: "LIVE", source: "CSV",
    });
    const closed = new Date((1_700_000_101) * 1000).toISOString();
    expect(t.trade_date).toBe(closed);
    expect(t.created_date).toBe(closed);
    expect(t.broker_trade_ref).toBeTruthy();
    expect(JSON.parse(t.custom_fields)).toMatchObject({ broker: "deriv", account_type: "live", contract_type: "CALL", broker_trade_id: "1" });
  });

  it("DEMO account trades go to the BACKTEST dataset; LIVE ones never do", async () => {
    await insertConn(env, userId, { account_id: "DEMO1", account_type: "demo" });
    await insertConn(env, userId, { account_id: "REAL1", account_type: "live" });
    // same fake serves both accounts; trade ids differ per account via separate runs
    await syncUserConnections(env, userId, deps(deriv([contract(1, 10, 12)])));
    const rows = await d1All<any>(env.DB, `SELECT t.dataset, json_extract(t.custom_fields,'$.broker_account') AS acct FROM trades t ORDER BY acct`);
    expect(rows).toEqual([{ dataset: "BACKTEST", acct: "DEMO1" }, { dataset: "LIVE", acct: "REAL1" }]);
  });

  it("a losing PUT becomes a Sell/Loss with negative P&L", async () => {
    await insertConn(env, userId);
    await syncUserConnections(env, userId, deps(deriv([contract(2, 10, 0, { contract_type: "PUT" })])));
    expect((await journal())[0]).toMatchObject({ direction: "Sell", result: "Loss", pl: -10 });
  });

  it("waits for the price: a partial row is NOT journaled, then is journaled once its price is fetched", async () => {
    await insertConn(env, userId);
    const first = await syncUserConnections(env, userId, deps(deriv([contract(1, 10, 14)]), { detailLimit: 0 }));
    expect(first[0]).toMatchObject({ synced: 1, partial: 1, journaled: 0 });
    expect(await journal()).toHaveLength(0);
    const second = await syncUserConnections(env, userId, deps(deriv([contract(1, 10, 14)])));
    expect(second[0]).toMatchObject({ updated: 1, journaled: 1 });
    expect((await journal())[0]).toMatchObject({ entry_price: 6543.21, exit_price: 6550 });
  });

  it("never journals a verified trade the broker gave no entry price for (entry_price cannot be invented)", async () => {
    await insertConn(env, userId);
    await syncUserConnections(env, userId, deps(deriv([contract(3, 10, 14, { entry_spot: null, exit_spot: null })])));
    expect(await journal()).toHaveLength(0);
    expect((await d1First<any>(env.DB, `SELECT data_quality FROM broker_trades`)).data_quality).toBe("verified");
  });

  it("is idempotent: syncing again, or calling the bridge twice, never duplicates a Journal entry", async () => {
    const conn = await insertConn(env, userId);
    const client = deriv([contract(1, 10, 14), contract(2, 5, 4)]);
    await syncUserConnections(env, userId, deps(client));
    await syncUserConnections(env, userId, deps(client));
    expect(await bridgeBrokerTrades(env, conn)).toBe(0);
    expect(await journal()).toHaveLength(2);
  });

  it("never touches the user's notes, emotion, setup or edits on a Journal entry", async () => {
    await insertConn(env, userId);
    const client = deriv([contract(1, 10, 14)]);
    await syncUserConnections(env, userId, deps(client));
    await d1Run(env.DB, `UPDATE trades SET notes = 'waited for the BOS', emotional_state = 'Calm', setup = 'Demand zone', plan_followed = 'Fully', reflection_completed = 1`);
    await syncUserConnections(env, userId, deps(client));
    await syncUserConnections(env, userId, deps(deriv([contract(1, 10, 99)])));
    expect(await journal()).toHaveLength(1);
    expect((await journal())[0]).toMatchObject({ notes: "waited for the BOS", emotional_state: "Calm", setup: "Demand zone", plan_followed: "Fully", reflection_completed: 1, pl: 4 });
  });

  it("a trade the user deletes from the Journal is not recreated by the next sync", async () => {
    await insertConn(env, userId);
    const client = deriv([contract(1, 10, 14)]);
    await syncUserConnections(env, userId, deps(client));
    await d1Run(env.DB, `DELETE FROM trades`);
    const again = await syncUserConnections(env, userId, deps(client));
    expect(again[0]!.journaled).toBe(0);
    expect(await journal()).toHaveLength(0);
    // the audit copy is still there
    expect(await d1All(env.DB, `SELECT id FROM broker_trades`)).toHaveLength(1);
  });

  it("existing manual / replay trades are left exactly as they were", async () => {
    await insertConn(env, userId);
    const now = nowIso();
    await d1Run(env.DB, `INSERT INTO trades (id, created_by_id, symbol, direction, entry_price, result, pl, dataset, source, created_date, updated_date) VALUES ('m1', ?, 'EURUSD', 'Buy', 1.1, 'Win', 25, 'LIVE', 'MANUAL', ?, ?)`, userId, now, now);
    await d1Run(env.DB, `INSERT INTO trades (id, created_by_id, symbol, direction, entry_price, result, pl, dataset, source, created_date, updated_date) VALUES ('b1', ?, 'R_75', 'Sell', 500, 'Loss', -3, 'BACKTEST', 'REPLAY', ?, ?)`, userId, now, now);
    await syncUserConnections(env, userId, deps(deriv([contract(1, 10, 14)])));
    const all = await journal();
    expect(all).toHaveLength(3);
    expect(all.find((t) => t.id === "m1")).toMatchObject({ source: "MANUAL", pl: 25, broker_trade_ref: null });
    expect(all.find((t) => t.id === "b1")).toMatchObject({ source: "REPLAY", dataset: "BACKTEST", broker_trade_ref: null });
  });

  it("only creates entries for the account owner (no cross-user leakage)", async () => {
    const other = await insertUser(env);
    await insertConn(env, other, { account_id: "OTHER" });
    await insertConn(env, userId, { account_id: "MINE" });
    await syncUserConnections(env, userId, deps(deriv([contract(1, 10, 14)])));
    expect((await d1All<any>(env.DB, `SELECT DISTINCT created_by_id AS u FROM trades`))).toEqual([{ u: userId }]);
  });

  it("MT5: journals the NET result (profit + commission + swap) with lot size, as LIVE", async () => {
    await insertConn(env, userId, { broker: "mt5_exness", account_id: "777", account_type: "live" });
    const meta = {
      getAccountInfo: async () => ({ currency: "USD" }),
      getHistoryDeals: async () => [
        { positionId: "p1", entryType: "DEAL_ENTRY_IN", type: "DEAL_TYPE_BUY", time: "2026-12-01T08:00:00Z", volume: 0.2, price: 1.1, symbol: "EURUSD" },
        { positionId: "p1", entryType: "DEAL_ENTRY_OUT", type: "DEAL_TYPE_SELL", time: "2026-12-01T09:00:00Z", volume: 0.2, price: 1.105, profit: 100, commission: -4, swap: -1 },
      ],
    } as unknown as MetaApiClient;
    const r = await syncUserConnections(env, userId, { derivClient: deriv([]), metaApiClient: meta, force: true });
    expect(r[0]).toMatchObject({ synced: 1, journaled: 1 });
    expect((await journal())[0]).toMatchObject({
      symbol: "EURUSD", direction: "Buy", entry_price: 1.1, exit_price: 1.105, lot_size: 0.2, stake: null,
      pl: 95, result: "Win", dataset: "LIVE", trade_date: "2026-12-01T09:00:00.000Z",
    });
  });

  it("a Journal-bridge failure never fails the sync: the broker trade is saved and the bridge retries next run", async () => {
    await insertConn(env, userId);
    const realPrepare = env.DB.prepare.bind(env.DB);
    let broken = true;
    (env.DB as any).prepare = (q: string) => {
      if (broken && q.includes("INSERT OR IGNORE INTO trades")) throw new Error("trades table unavailable");
      return realPrepare(q);
    };
    const client = deriv([contract(1, 10, 14)]);
    const first = await syncUserConnections(env, userId, deps(client));
    expect(first[0]).toMatchObject({ synced: 1 });
    expect(first[0]!.error).toBeUndefined();
    expect(first[0]!.journal_error).toContain("unavailable");
    expect(await d1All(env.DB, `SELECT id FROM broker_trades`)).toHaveLength(1);
    expect((await d1First<any>(env.DB, `SELECT status, last_error FROM broker_connections`))).toMatchObject({ status: "connected", last_error: null });
    broken = false;
    const second = await syncUserConnections(env, userId, deps(client));
    expect(second[0]!.journaled).toBe(1); // retried and caught up
  });

  it("the partial unique index prevents a double Journal entry even if two bridges race", async () => {
    const conn = await insertConn(env, userId);
    await syncUserConnections(env, userId, deps(deriv([contract(1, 10, 14)])));
    await d1Run(env.DB, `UPDATE broker_trades SET journaled_at = NULL`); // simulate the second racer still seeing it unjournaled
    expect(await bridgeBrokerTrades(env, conn)).toBe(1); // statement runs...
    expect(await journal()).toHaveLength(1); // ...but INSERT OR IGNORE kept it to one entry
  });
});
