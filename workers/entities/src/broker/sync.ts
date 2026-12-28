// Broker trade sync — orchestration, field mapping and persistence.
//
// TRUTH RULES (why the code is shaped this way):
//   1. Broker-owned fields (symbol, prices, P&L, fees, swap, times, stake...)
//      only ever come from the broker's own data. A field we could not get is
//      NULL (shown as "—"), never a made-up 0 or a guess.
//   2. Every row carries data_quality:
//        verified = built from the broker's per-contract / per-position data
//        partial  = real P&L/times/stake, but prices (or symbol) not fetched yet
//        imported = parsed from a user-supplied MT5 statement
//        legacy   = written by the pre-0008 sync (known wrong for Deriv)
//      A write can only replace a row of lower-or-equal quality, so a good row
//      is never overwritten by a worse one, and partial/legacy rows are
//      upgraded automatically.
//   3. User-owned fields (emotion_tag, note, r_multiple) are never touched by
//      a sync — the upsert below simply does not list them.
//   4. Sync is incremental (cursor + overlap), idempotent (upsert on
//      broker + account + trade id) and self-limiting (backoff on failures).
//
// The mapping functions are pure (no network/D1) so they are unit-tested
// against realistic payloads.

import type { Env } from "@synthedge/shared";
import { d1All, d1First, d1Run, nowIso, ulid } from "@synthedge/shared";
import { decryptToken } from "./crypto";
import { bridgeBrokerTrades } from "./journal";
import { DerivAuthError, DerivRateLimitError, type DerivClient, type DerivContract } from "./derivClient";
import type { MetaApiClient, MetaApiDeal } from "./metaApiClient";

export type DataQuality = "verified" | "partial" | "imported" | "legacy";

export interface BrokerConnectionRow {
  id: string;
  created_by_id: string;
  broker: "deriv" | "mt5_exness";
  account_id: string;
  account_type: "live" | "demo";
  status: "connected" | "error" | "disconnected";
  last_synced_at: string | null;
  encrypted_token: string | null;
  metaapi_account_id: string | null;
  server: string | null;
  consecutive_failures?: number | null;
  next_retry_at?: string | null;
}

export interface BrokerTradeInsert {
  created_by_id: string;
  broker: "deriv" | "mt5_exness";
  account_id: string;
  account_type: "live" | "demo";
  broker_trade_id: string;
  symbol: string;
  side: "buy" | "sell";
  volume: number | null;
  entry_price: number | null;
  exit_price: number | null;
  stop_loss: number | null;
  take_profit: number | null;
  opened_at: string | null;
  closed_at: string | null;
  currency: string;
  pnl: number;
  fees: number;
  swap: number;
  duration_seconds: number | null;
  result: "win" | "loss" | "breakeven";
  raw_payload: string;
  data_quality: "verified" | "partial" | "imported";
  source: "auto" | "csv";
  contract_type: string | null;
  stake: number | null;
}

export interface SyncResult {
  connectionId: string;
  broker: "deriv" | "mt5_exness";
  /** brand-new trades written */
  synced: number;
  /** existing rows upgraded to better data */
  updated?: number;
  /** rows still missing broker detail after this run (upgraded by later runs) */
  partial?: number;
  /** Journal entries created automatically from broker trades during this run */
  journaled?: number;
  /** set when turning broker trades into Journal entries failed (the sync itself still succeeded) */
  journal_error?: string;
  /** why nothing was done: 'recent' | 'backoff' | 'busy' | 'manual-import' */
  skipped?: string;
  /** when skipped for 'backoff': the earliest time a retry will be attempted (ISO) */
  retry_at?: string;
  error?: string;
}

export interface SyncDeps {
  derivClient: DerivClient;
  metaApiClient: MetaApiClient | null; // null if METAAPI_TOKEN isn't configured
  forceHours?: number;
  /** Bypass the "synced recently" throttle (manual Sync now). It NEVER bypasses a failure/rate-limit backoff. */
  force?: boolean;
  /** Max Deriv per-contract detail lookups per run (default 40 — Deriv allows 80/min for that call group). */
  detailLimit?: number;
  /** After a sync ends, keep the account's lease this long so rapid repeat requests are refused (default 0). */
  cooldownMs?: number;
  /** Pause between accounts in one request so we don't burst Deriv (default 0; the Worker sets ~1s). */
  paceMs?: number;
  /** Test hook. */
  sleep?: (ms: number) => Promise<void>;
}

// -- tunables ------------------------------------------------------------------

export const MIN_SYNC_INTERVAL_MS = 10 * 60 * 1000; // app-open syncs inside this window are skipped
export const DAILY_INTERVAL_MS = 20 * 60 * 60 * 1000; // cron treats a connection as due after 20h
const BACKOFF_BASE_MS = 15 * 60 * 1000;
const BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
const ERROR_AFTER_FAILURES = 3;
const RATE_LIMIT_BACKOFF_BASE_MS = 2 * 60 * 1000;
const RATE_LIMIT_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
const SYNC_LEASE_MS = 2 * 60 * 1000; // longer than any single sync should take
const DERIV_FIRST_SYNC_DAYS = 30;
const DERIV_OVERLAP_SEC = 2 * 86400;
const DERIV_MAX_BACKFILL_DAYS = 365;
const MT5_FIRST_SYNC_DAYS = 30;
const MT5_OVERLAP_MS = 14 * 86400 * 1000; // catches positions opened before the cursor
const WRITE_BATCH = 50;

// -- small helpers ---------------------------------------------------------------

/** Kill float noise (0.1+0.2) without losing real precision. */
export function r8(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}

export function resultFor(net: number): "win" | "loss" | "breakeven" {
  return net > 0 ? "win" : net < 0 ? "loss" : "breakeven";
}

export function qualityRank(q: string | null | undefined): number {
  switch (q) {
    case "verified":
      return 3;
    case "imported":
      return 2;
    case "partial":
      return 1;
    default:
      return 0; // legacy / unknown
  }
}

const iso = (sec: number | null | undefined) => (sec ? new Date(sec * 1000).toISOString() : null);

// -- Deriv mapping --------------------------------------------------------------------

const DERIV_SELL_TYPES = new Set(["PUT", "PUTE", "LOWER", "MULTDOWN", "RESETPUT", "TURBOSSHORT", "VANILLALONGPUT"]);

export function mapDerivContractsToTrades(
  contracts: DerivContract[],
  conn: Pick<BrokerConnectionRow, "created_by_id" | "account_id" | "account_type">
): BrokerTradeInsert[] {
  return contracts.map((c) => {
    // profit_table has no profit field: profit is what it sold for minus what it cost.
    const pnl = r8(c.sell_price - c.buy_price);
    const verified = c.detail_fetched && !!c.symbol && !!c.contract_type;
    return {
      created_by_id: conn.created_by_id,
      broker: "deriv",
      account_id: conn.account_id,
      account_type: conn.account_type,
      broker_trade_id: c.contract_id,
      symbol: c.symbol ?? "UNKNOWN",
      side: c.contract_type && DERIV_SELL_TYPES.has(c.contract_type) ? "sell" : "buy",
      volume: null, // Deriv contracts have a stake, not a lot size
      entry_price: c.entry_spot,
      exit_price: c.exit_spot,
      stop_loss: null,
      take_profit: null,
      opened_at: iso(c.purchase_time),
      closed_at: iso(c.sell_time),
      currency: c.currency || "USD",
      pnl,
      fees: 0,
      swap: 0,
      duration_seconds: c.purchase_time && c.sell_time ? c.sell_time - c.purchase_time : null,
      result: resultFor(pnl),
      raw_payload: JSON.stringify(c.raw ?? null),
      data_quality: verified ? "verified" : "partial",
      source: "auto",
      contract_type: c.contract_type,
      stake: c.buy_price,
    } satisfies BrokerTradeInsert;
  });
}

// -- MT5 mapping ----------------------------------------------------------------------

const NON_TRADE_DEAL = /BALANCE|CREDIT|CHARGE|CORRECTION|BONUS|INTEREST|DIVIDEND|TAX|COMMISSION/i;
const IN_TYPES = new Set(["DEAL_ENTRY_IN", "ENTRY_IN"]);
const OUT_TYPES = new Set(["DEAL_ENTRY_OUT", "DEAL_ENTRY_INOUT", "DEAL_ENTRY_OUT_BY", "ENTRY_OUT"]);

function vwap(deals: MetaApiDeal[]): number | null {
  const priced = deals.filter((d) => typeof d.price === "number");
  if (!priced.length) return null;
  const totalVol = priced.reduce((s, d) => s + Number(d.volume || 0), 0);
  if (totalVol <= 0) return priced[0]!.price!;
  return r8(priced.reduce((s, d) => s + d.price! * Number(d.volume || 0), 0) / totalVol);
}

const sum = (deals: MetaApiDeal[], f: (d: MetaApiDeal) => number | undefined) =>
  r8(deals.reduce((s, d) => s + Number(f(d) || 0), 0));

export function mapMt5DealsToTrades(
  deals: MetaApiDeal[],
  conn: Pick<BrokerConnectionRow, "created_by_id" | "account_id" | "account_type">,
  currency = "USD"
): BrokerTradeInsert[] {
  const byPosition = new Map<string, MetaApiDeal[]>();
  for (const d of deals) {
    const pid = d.positionId || d.id;
    if (!pid || pid === "0") continue;
    // Deposits, withdrawals, bonuses etc. are not trades.
    if (!d.positionId && NON_TRADE_DEAL.test(d.type ?? "")) continue;
    const group = byPosition.get(pid) ?? [];
    group.push(d);
    byPosition.set(pid, group);
  }

  const trades: BrokerTradeInsert[] = [];
  for (const [positionId, ds] of byPosition) {
    const ins = ds.filter((x) => IN_TYPES.has(x.entryType ?? ""));
    const outs = ds.filter((x) => OUT_TYPES.has(x.entryType ?? ""));
    // A position with no closing deal is still OPEN — it is not a finished trade.
    // It will be written (and its P&L known) once it closes.
    if (!outs.length) continue;

    const times = (list: MetaApiDeal[]) =>
      list.map((x) => (x.time ? new Date(x.time).getTime() : NaN)).filter((t) => Number.isFinite(t));
    const inTimes = times(ins);
    const outTimes = times(outs);
    const openedMs = inTimes.length ? Math.min(...inTimes) : null;
    const closedMs = outTimes.length ? Math.max(...outTimes) : null;

    // Side: the opening deal's direction. If the opening deal is outside the
    // fetched window, the closing deal runs the opposite way (a SELL closes a BUY).
    const dealIsSell = (x: MetaApiDeal | undefined) => (x?.type ?? "").toUpperCase().includes("SELL");
    const side: "buy" | "sell" = ins.length ? (dealIsSell(ins[0]) ? "sell" : "buy") : dealIsSell(outs[0]) ? "buy" : "sell";

    const pnl = sum(ds, (x) => x.profit);
    const fees = sum(ds, (x) => x.commission);
    const swap = sum(ds, (x) => x.swap);
    const symbol = ds.find((x) => x.symbol)?.symbol;

    trades.push({
      created_by_id: conn.created_by_id,
      broker: "mt5_exness",
      account_id: conn.account_id,
      account_type: conn.account_type,
      broker_trade_id: positionId,
      symbol: symbol || "UNKNOWN",
      side,
      volume: ins.length ? sum(ins, (x) => x.volume) : sum(outs, (x) => x.volume),
      entry_price: ins.length ? vwap(ins) : null,
      exit_price: vwap(outs),
      stop_loss: null,
      take_profit: null,
      opened_at: openedMs !== null ? new Date(openedMs).toISOString() : null,
      closed_at: closedMs !== null ? new Date(closedMs).toISOString() : null,
      currency,
      pnl,
      fees,
      swap,
      duration_seconds: openedMs !== null && closedMs !== null ? Math.floor((closedMs - openedMs) / 1000) : null,
      // Net of commission and swap: a gross win can be a net loss.
      result: resultFor(r8(pnl + fees + swap)),
      raw_payload: JSON.stringify(ds),
      data_quality: ins.length > 0 && !!symbol ? "verified" : "partial",
      source: "auto",
      contract_type: null,
      stake: null,
    });
  }
  return trades;
}

// -- Persistence -----------------------------------------------------------------------

const TRADE_COLUMNS = [
  "id", "created_by_id", "broker", "account_id", "account_type", "broker_trade_id", "symbol", "side", "volume",
  "entry_price", "exit_price", "stop_loss", "take_profit", "opened_at", "closed_at", "currency", "pnl", "fees",
  "swap", "duration_seconds", "result", "raw_payload", "data_quality", "source", "contract_type", "stake",
  "synced_at", "created_date", "updated_date",
] as const;

const rankSql = (expr: string) =>
  `(CASE ${expr} WHEN 'verified' THEN 3 WHEN 'imported' THEN 2 WHEN 'partial' THEN 1 ELSE 0 END)`;

// Upsert on the table's UNIQUE(broker, account_id, broker_trade_id).
//  - only broker-owned columns are listed; emotion_tag / note / r_multiple / created_* are never touched
//  - the WHERE makes it impossible for a worse row to overwrite a better one
//  - COALESCE keeps a previously-fetched value when the new run could not fetch it
const UPSERT_SQL = `INSERT INTO broker_trades (${TRADE_COLUMNS.join(", ")})
VALUES (${TRADE_COLUMNS.map(() => "?").join(", ")})
ON CONFLICT(broker, account_id, broker_trade_id) DO UPDATE SET
  symbol = excluded.symbol,
  side = excluded.side,
  volume = COALESCE(excluded.volume, broker_trades.volume),
  entry_price = COALESCE(excluded.entry_price, broker_trades.entry_price),
  exit_price = COALESCE(excluded.exit_price, broker_trades.exit_price),
  stop_loss = COALESCE(excluded.stop_loss, broker_trades.stop_loss),
  take_profit = COALESCE(excluded.take_profit, broker_trades.take_profit),
  opened_at = COALESCE(excluded.opened_at, broker_trades.opened_at),
  closed_at = excluded.closed_at,
  currency = excluded.currency,
  pnl = excluded.pnl,
  fees = excluded.fees,
  swap = excluded.swap,
  duration_seconds = COALESCE(excluded.duration_seconds, broker_trades.duration_seconds),
  result = excluded.result,
  raw_payload = excluded.raw_payload,
  data_quality = excluded.data_quality,
  source = excluded.source,
  contract_type = COALESCE(excluded.contract_type, broker_trades.contract_type),
  stake = COALESCE(excluded.stake, broker_trades.stake),
  synced_at = excluded.synced_at,
  updated_date = excluded.updated_date
WHERE ${rankSql("excluded.data_quality")} >= ${rankSql("broker_trades.data_quality")}`;

export async function getExistingQualities(
  env: Env,
  broker: "deriv" | "mt5_exness",
  accountId: string
): Promise<Map<string, string>> {
  const rows = await d1All<{ broker_trade_id: string; data_quality: string }>(
    env.DB,
    `SELECT broker_trade_id, data_quality FROM broker_trades WHERE broker = ? AND account_id = ?`,
    broker,
    accountId
  );
  return new Map(rows.map((r) => [r.broker_trade_id, r.data_quality]));
}

/** Drops trades that would not improve on what is stored (never rewrites a verified row). */
export function filterWritable(trades: BrokerTradeInsert[], existing: Map<string, string>): BrokerTradeInsert[] {
  return trades.filter((t) => {
    const q = existing.get(t.broker_trade_id);
    if (q === undefined) return true;
    if (q === "verified") return false;
    return qualityRank(t.data_quality) >= qualityRank(q);
  });
}

export async function upsertTrades(
  env: Env,
  trades: BrokerTradeInsert[],
  existing: Map<string, string>
): Promise<{ inserted: number; updated: number; partial: number }> {
  let inserted = 0;
  let updated = 0;
  let partial = 0;
  const now = nowIso();

  for (let i = 0; i < trades.length; i += WRITE_BATCH) {
    const chunk = trades.slice(i, i + WRITE_BATCH);
    // One D1 batch = one round trip and one transaction (also keeps us far from the subrequest limit).
    await env.DB.batch(
      chunk.map((t) =>
        env.DB.prepare(UPSERT_SQL).bind(
          ulid(), t.created_by_id, t.broker, t.account_id, t.account_type, t.broker_trade_id, t.symbol, t.side,
          t.volume, t.entry_price, t.exit_price, t.stop_loss, t.take_profit, t.opened_at, t.closed_at, t.currency,
          t.pnl, t.fees, t.swap, t.duration_seconds, t.result, t.raw_payload, t.data_quality, t.source,
          t.contract_type, t.stake, now, now, now
        )
      )
    );
    for (const t of chunk) {
      if (!existing.has(t.broker_trade_id)) inserted++;
      else if (qualityRank(t.data_quality) > qualityRank(existing.get(t.broker_trade_id))) updated++;
      if (t.data_quality === "partial") partial++;
    }
  }
  return { inserted, updated, partial };
}

/** Journal bridge failures never fail the sync: broker_trades is already saved; the bridge retries next run. */
async function journalAfterSync(
  env: Env,
  conn: BrokerConnectionRow
): Promise<{ journaled?: number; journal_error?: string }> {
  try {
    return { journaled: await bridgeBrokerTrades(env, conn) };
  } catch (e) {
    return { journal_error: (e instanceof Error ? e.message : String(e)).slice(0, 200) };
  }
}

// -- Connection state / backoff ---------------------------------------------------------

async function markConnectionSynced(env: Env, connectionId: string, startedIso: string): Promise<void> {
  await d1Run(
    env.DB,
    `UPDATE broker_connections
        SET last_synced_at = ?, status = 'connected', last_error = NULL,
            consecutive_failures = 0, next_retry_at = NULL, updated_date = ?
      WHERE id = ?`,
    startedIso,
    nowIso(),
    connectionId
  );
}

export function backoffMs(failures: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
}

/** Gentler curve for HTTP 429: 2m, 4m, 8m ... capped at 6h (and never less than Deriv's Retry-After). */
export function rateLimitBackoffMs(failures: number, retryAfterSec: number | null): number {
  const own = Math.min(RATE_LIMIT_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), RATE_LIMIT_BACKOFF_MAX_MS);
  return Math.max(own, (retryAfterSec ?? 0) * 1000);
}

async function markConnectionFailure(env: Env, conn: BrokerConnectionRow, err: unknown): Promise<string> {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  const permanent = err instanceof DerivAuthError || (err as { permanent?: boolean })?.permanent === true;
  const rateLimited = err instanceof DerivRateLimitError;
  const failures = (conn.consecutive_failures ?? 0) + 1;
  // Bad credentials: stop and ask the user to reconnect.
  // Rate limited (429): temporary by definition — the account stays 'connected' however many times it
  //   happens, and the next attempt waits at least as long as Deriv's Retry-After.
  // Anything else: stays 'connected' (retried with backoff) until it has failed several times in a row.
  const status = permanent || (!rateLimited && failures >= ERROR_AFTER_FAILURES) ? "error" : "connected";
  const nextRetry = permanent
    ? null
    : new Date(
        Date.now() + (rateLimited ? rateLimitBackoffMs(failures, err.retryAfterSec) : backoffMs(failures))
      ).toISOString();
  await d1Run(
    env.DB,
    `UPDATE broker_connections
        SET status = ?, last_error = ?, consecutive_failures = ?, next_retry_at = ?, updated_date = ?
      WHERE id = ?`,
    status,
    message,
    failures,
    nextRetry,
    nowIso(),
    conn.id
  );
  return message;
}

// -- Per-connection lease (stops concurrent syncs of the same account) --------------------

/** Atomically takes the account's lease. false = another sync is running (or just finished, see cooldownMs). */
export async function acquireSyncLease(env: Env, connectionId: string): Promise<boolean> {
  try {
    const res = await d1Run(
      env.DB,
      `UPDATE broker_connections SET sync_lock_until = ? WHERE id = ? AND (sync_lock_until IS NULL OR sync_lock_until <= ?)`,
      new Date(Date.now() + SYNC_LEASE_MS).toISOString(),
      connectionId,
      nowIso()
    );
    return (res.meta?.changes ?? 0) > 0;
  } catch (e) {
    // Migration 0009 not applied yet: run unlocked rather than break syncing.
    if (/no such column|sync_lock_until/i.test(String(e))) return true;
    throw e;
  }
}

export async function releaseSyncLease(env: Env, connectionId: string, cooldownMs: number): Promise<void> {
  try {
    await d1Run(
      env.DB,
      `UPDATE broker_connections SET sync_lock_until = ? WHERE id = ?`,
      cooldownMs > 0 ? new Date(Date.now() + cooldownMs).toISOString() : null,
      connectionId
    );
  } catch (e) {
    if (!/no such column|sync_lock_until/i.test(String(e))) throw e;
  }
}

export function skipReason(conn: BrokerConnectionRow, force: boolean | undefined, nowMs = Date.now()): string | null {
  // An active failure / rate-limit backoff is never bypassed — not even by "Sync now" — because
  // hammering a limiter is exactly what extends it.
  if (conn.next_retry_at && Date.parse(conn.next_retry_at) > nowMs) return "backoff";
  if (!force && conn.last_synced_at && nowMs - Date.parse(conn.last_synced_at) < MIN_SYNC_INTERVAL_MS) return "recent";
  return null;
}

/** Skip checks + lease around one connection's sync. */
async function guarded(
  env: Env,
  conn: BrokerConnectionRow,
  deps: SyncDeps,
  base: Pick<SyncResult, "connectionId" | "broker">,
  run: () => Promise<SyncResult>
): Promise<SyncResult> {
  const skipped = skipReason(conn, deps.force);
  if (skipped) return { ...base, synced: 0, skipped, ...(skipped === "backoff" && conn.next_retry_at ? { retry_at: conn.next_retry_at } : {}) };
  if (!(await acquireSyncLease(env, conn.id))) return { ...base, synced: 0, skipped: "busy" };
  try {
    return await run();
  } finally {
    await releaseSyncLease(env, conn.id, deps.cooldownMs ?? 0);
  }
}

// -- Sync per connection -----------------------------------------------------------------

export async function syncDerivConnection(env: Env, conn: BrokerConnectionRow, deps: SyncDeps): Promise<SyncResult> {
  const base = { connectionId: conn.id, broker: "deriv" as const };
  return guarded(env, conn, deps, base, async () => {
  try {
    if (!conn.encrypted_token) throw new DerivAuthError("Connection has no stored token — reconnect your Deriv account.");
    const token = await decryptToken(env, conn.encrypted_token);
    const startedIso = nowIso();
    const nowSec = Math.floor(Date.now() / 1000);

    const existing = await getExistingQualities(env, "deriv", conn.account_id);

    // Window: cursor minus an overlap (late-settling contracts), or the first-sync default.
    let since = deps.forceHours
      ? nowSec - deps.forceHours * 3600
      : conn.last_synced_at
        ? Math.floor(Date.parse(conn.last_synced_at) / 1000) - DERIV_OVERLAP_SEC
        : nowSec - DERIV_FIRST_SYNC_DAYS * 86400;

    // Keep reaching back until every legacy/partial row has been upgraded.
    const oldestUnverified = await d1First<{ m: string | null }>(
      env.DB,
      `SELECT MIN(closed_at) AS m FROM broker_trades
        WHERE broker = 'deriv' AND account_id = ? AND data_quality IN ('legacy', 'partial') AND closed_at IS NOT NULL`,
      conn.account_id
    );
    if (oldestUnverified?.m) {
      const floor = nowSec - DERIV_MAX_BACKFILL_DAYS * 86400;
      since = Math.min(since, Math.max(floor, Math.floor(Date.parse(oldestUnverified.m) / 1000) - 60));
    }

    const contracts = await deps.derivClient.fetchClosedContracts(token, conn.account_id, since, nowSec, {
      detailLimit: deps.detailLimit ?? 40,
      wantDetail: (id) => existing.get(id) !== "verified",
    });

    const writable = filterWritable(mapDerivContractsToTrades(contracts, conn), existing);
    const { inserted, updated, partial } = await upsertTrades(env, writable, existing);

    await markConnectionSynced(env, conn.id, startedIso);
    return { ...base, synced: inserted, updated, partial, ...(await journalAfterSync(env, conn)) };
  } catch (e) {
    const message = await markConnectionFailure(env, conn, e);
    return { ...base, synced: 0, error: message };
  }
  });
}

export async function syncMt5Connection(env: Env, conn: BrokerConnectionRow, deps: SyncDeps): Promise<SyncResult> {
  const base = { connectionId: conn.id, broker: "mt5_exness" as const };

  // A statement-import-only account has no MetaAPI link; nothing to sync automatically.
  if (!conn.metaapi_account_id) return { ...base, synced: 0, skipped: "manual-import" };

  return guarded(env, conn, deps, base, async () => {
  try {
    if (!deps.metaApiClient) throw new Error("METAAPI_TOKEN not configured");

    const startedIso = nowIso();
    const now = new Date();
    let since = deps.forceHours
      ? new Date(now.getTime() - deps.forceHours * 3600 * 1000)
      : conn.last_synced_at
        ? new Date(Date.parse(conn.last_synced_at) - MT5_OVERLAP_MS)
        : new Date(now.getTime() - MT5_FIRST_SYNC_DAYS * 86400 * 1000);

    // Rows saved before the truthful sync (legacy) or missing their opening deal (partial):
    // reach back far enough to re-read and upgrade them.
    const oldestUnverified = await d1First<{ m: string | null }>(
      env.DB,
      `SELECT MIN(closed_at) AS m FROM broker_trades
        WHERE broker = 'mt5_exness' AND account_id = ? AND data_quality IN ('legacy', 'partial') AND closed_at IS NOT NULL`,
      conn.account_id
    );
    if (oldestUnverified?.m) {
      const floor = now.getTime() - DERIV_MAX_BACKFILL_DAYS * 86400 * 1000;
      const target = Math.max(floor, Date.parse(oldestUnverified.m) - 14 * 86400 * 1000);
      if (target < since.getTime()) since = new Date(target);
    }

    // Account currency, so P&L is never silently labelled USD on a non-USD account.
    let currency = "USD";
    try {
      const info = await deps.metaApiClient.getAccountInfo(conn.metaapi_account_id!);
      if (info?.currency) currency = info.currency;
    } catch {
      /* keep USD; non-fatal */
    }

    const deals = await deps.metaApiClient.getHistoryDeals(conn.metaapi_account_id!, since, now);
    const existing = await getExistingQualities(env, "mt5_exness", conn.account_id);
    const writable = filterWritable(mapMt5DealsToTrades(deals, conn, currency), existing);
    const { inserted, updated, partial } = await upsertTrades(env, writable, existing);

    await markConnectionSynced(env, conn.id, startedIso);
    return { ...base, synced: inserted, updated, partial, ...(await journalAfterSync(env, conn)) };
  } catch (e) {
    const message = await markConnectionFailure(env, conn, e);
    return { ...base, synced: 0, error: message };
  }
  });
}

export async function syncConnection(env: Env, conn: BrokerConnectionRow, deps: SyncDeps): Promise<SyncResult> {
  return conn.broker === "deriv" ? syncDerivConnection(env, conn, deps) : syncMt5Connection(env, conn, deps);
}

/** Syncs one user's own connections (app open / "Sync now"). */
export async function syncUserConnections(env: Env, userId: string, deps: SyncDeps): Promise<SyncResult[]> {
  const conns = await d1All<BrokerConnectionRow>(
    env.DB,
    `SELECT * FROM broker_connections WHERE created_by_id = ? AND status IN ('connected', 'error')`,
    userId
  );
  return syncSequentially(env, conns, deps);
}

/** One account at a time, with a short pause after any account that actually talked to the broker. */
async function syncSequentially(env: Env, conns: BrokerConnectionRow[], deps: SyncDeps): Promise<SyncResult[]> {
  const results: SyncResult[] = [];
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < conns.length; i++) {
    const res = await syncConnection(env, conns[i]!, deps);
    results.push(res);
    if ((deps.paceMs ?? 0) > 0 && !res.skipped && i < conns.length - 1) await sleep(deps.paceMs!);
  }
  return results;
}

/** Every 'connected' connection across all users (admin sync-all). */
export async function syncAllConnections(env: Env, deps: SyncDeps): Promise<SyncResult[]> {
  const conns = await d1All<BrokerConnectionRow>(env.DB, `SELECT * FROM broker_connections WHERE status = 'connected'`);
  return syncSequentially(env, conns, deps);
}

/**
 * Connections that are due for their daily sync: not synced in the last ~20h,
 * not in failure backoff, and with something to sync from. The cron calls this
 * hourly with a small limit so each run stays inside the free-plan subrequest
 * budget; a connection the user already synced by opening the app is simply
 * not due, so the cron costs nothing for active users.
 */
export async function selectDueConnections(env: Env, limit: number): Promise<BrokerConnectionRow[]> {
  const nowMs = Date.now();
  return d1All<BrokerConnectionRow>(
    env.DB,
    `SELECT * FROM broker_connections
      WHERE status = 'connected'
        AND (encrypted_token IS NOT NULL OR metaapi_account_id IS NOT NULL)
        AND (next_retry_at IS NULL OR next_retry_at <= ?)
        AND (last_synced_at IS NULL OR last_synced_at <= ?)
      ORDER BY COALESCE(last_synced_at, '') ASC
      LIMIT ?`,
    new Date(nowMs).toISOString(),
    new Date(nowMs - DAILY_INTERVAL_MS).toISOString(),
    limit
  );
}

/**
 * What the hourly cron runs. Each run takes at most `budget` connections that are due for their
 * daily sync (see selectDueConnections) and syncs them one at a time. The small budget keeps a run
 * inside the free-plan subrequest limit; raise it on the paid plan. Users who open the app are
 * synced by the app itself, so they are never "due" and cost nothing here.
 */
export async function runDailyBrokerJob(env: Env, deps: SyncDeps, budget = 2): Promise<SyncResult[]> {
  const due = await selectDueConnections(env, budget);
  // force bypasses the 10-minute throttle only; an active backoff / lease still wins (see skipReason).
  return syncSequentially(env, due, { ...deps, force: true });
}
