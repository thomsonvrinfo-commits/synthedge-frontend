// Broker -> Journal bridge.
//
// The broker sync writes the broker's own record of each closed trade to `broker_trades` (the
// audit/source-of-truth copy). The Journal, KPIs, Dashboard and analytics all read `trades`.
// This module turns each verified broker trade into a normal Journal entry automatically, so the
// user never logs a synced trade by hand:
//
//   dataset   live account -> LIVE, demo account -> BACKTEST
//   source    'CSV' (the closest value the existing CHECK constraint on trades.source allows —
//             SQLite cannot widen a CHECK without rebuilding the table). The app recognises these
//             rows by trades.broker_trade_ref, not by source, and shows a "Broker" badge.
//   when      trade_date and created_date are the broker's CLOSE time, so the equity curve and
//             ordering follow when the trade happened, not when it was imported.
//   P&L       pl = net result (profit + commission + swap); stake / lot size kept as the broker gave them.
//
// Rules:
//   - Only VERIFIED rows with an entry price are bridged. A partial row (prices still being fetched)
//     waits; the Journal's entry_price is NOT NULL and we do not invent one.
//   - One Journal entry per broker trade (unique broker_trade_ref); re-running is a no-op.
//   - broker_trades.journaled_at is set with the insert, in the same batch, and never cleared: a trade
//     the user deletes from the Journal is not recreated.
//   - After creation the sync never touches the Journal entry again, so notes, emotions,
//     reflections, setup, screenshots and any edits the user makes are always safe.

import type { Env } from "@synthedge/shared";
import { d1All, nowIso, ulid } from "@synthedge/shared";

const r8 = (n: number): number => Math.round(n * 1e8) / 1e8;

interface UnjournaledRow {
  id: string;
  created_by_id: string;
  broker: "deriv" | "mt5_exness";
  account_id: string;
  account_type: "live" | "demo";
  broker_trade_id: string;
  symbol: string;
  side: "buy" | "sell";
  volume: number | null;
  entry_price: number;
  exit_price: number | null;
  stop_loss: number | null;
  take_profit: number | null;
  opened_at: string | null;
  closed_at: string;
  currency: string | null;
  pnl: number;
  fees: number | null;
  swap: number | null;
  result: "win" | "loss" | "breakeven";
  contract_type: string | null;
  stake: number | null;
}

const BATCH_PAIRS = 25; // 25 trades = 50 statements per D1 batch
const MAX_PER_RUN = 500; // a big first-time backlog finishes over the next syncs

const RESULT_TITLE = { win: "Win", loss: "Loss", breakeven: "Breakeven" } as const;

const INSERT_TRADE_SQL = `INSERT OR IGNORE INTO trades
  (id, created_by_id, symbol, direction, entry_price, exit_price, stop_loss, take_profit, lot_size, stake,
   result, pl, profit_loss, dataset, source, trade_date, custom_fields, broker_trade_ref, created_date, updated_date)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CSV', ?, ?, ?, ?, ?)`;

/**
 * Creates Journal entries for one connection's verified, not-yet-journaled broker trades.
 * Returns how many Journal entries were created. Idempotent and safe to call after every sync.
 */
export async function bridgeBrokerTrades(
  env: Env,
  conn: { created_by_id: string; broker: "deriv" | "mt5_exness"; account_id: string }
): Promise<number> {
  const rows = await d1All<UnjournaledRow>(
    env.DB,
    `SELECT id, created_by_id, broker, account_id, account_type, broker_trade_id, symbol, side, volume,
            entry_price, exit_price, stop_loss, take_profit, opened_at, closed_at, currency, pnl, fees, swap,
            result, contract_type, stake
       FROM broker_trades
      WHERE created_by_id = ? AND broker = ? AND account_id = ?
        AND journaled_at IS NULL
        AND data_quality = 'verified'
        AND closed_at IS NOT NULL
        AND entry_price IS NOT NULL
      ORDER BY closed_at ASC
      LIMIT ?`,
    conn.created_by_id,
    conn.broker,
    conn.account_id,
    MAX_PER_RUN
  );
  if (!rows.length) return 0;

  let created = 0;
  const now = nowIso();
  for (let i = 0; i < rows.length; i += BATCH_PAIRS) {
    const chunk = rows.slice(i, i + BATCH_PAIRS);
    const statements = chunk.flatMap((t) => {
      const net = r8(t.pnl + (t.fees ?? 0) + (t.swap ?? 0));
      const custom = JSON.stringify({
        broker: t.broker,
        broker_account: t.account_id,
        account_type: t.account_type,
        broker_trade_id: t.broker_trade_id,
        currency: t.currency ?? undefined,
        contract_type: t.contract_type ?? undefined,
        fees: t.fees ?? 0,
        swap: t.swap ?? 0,
      });
      return [
        env.DB.prepare(INSERT_TRADE_SQL).bind(
          ulid(),
          t.created_by_id,
          t.symbol,
          t.side === "buy" ? "Buy" : "Sell",
          t.entry_price,
          t.exit_price,
          t.stop_loss,
          t.take_profit,
          t.broker === "mt5_exness" ? t.volume : null,
          t.broker === "deriv" ? t.stake : null,
          RESULT_TITLE[t.result],
          net,
          net,
          t.account_type === "demo" ? "BACKTEST" : "LIVE",
          t.closed_at, // trade_date: when it actually happened
          custom,
          t.id, // broker_trade_ref
          t.closed_at, // created_date: keeps list order + equity curve in trade-time order
          now
        ),
        env.DB.prepare(`UPDATE broker_trades SET journaled_at = ? WHERE id = ? AND journaled_at IS NULL`).bind(now, t.id),
      ];
    });
    await env.DB.batch(statements);
    created += chunk.length;
  }
  return created;
}
