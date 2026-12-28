import { describe, it, expect } from "vitest";
import { mapDerivContractsToTrades, mapMt5DealsToTrades, backoffMs, rateLimitBackoffMs, skipReason, filterWritable } from "./sync";
import { normaliseProfitTableRow, type DerivContract } from "./derivClient";

const CONN = { created_by_id: "user_1", account_id: "CR123456", account_type: "live" as const };

const contract = (over: Partial<DerivContract> = {}): DerivContract => ({
  contract_id: "987654321",
  transaction_id: "111",
  symbol: "R_10",
  contract_type: "CALL",
  buy_price: 10,
  sell_price: 14.5,
  payout: 19.5,
  purchase_time: 1700000000,
  sell_time: 1700000300,
  currency: "USD",
  entry_spot: 6543.21,
  exit_spot: 6550,
  detail_fetched: true,
  raw: { x: 1 },
  ...over,
});

describe("normaliseProfitTableRow (new Deriv profit_table shape)", () => {
  it("reads the documented fields and has NO profit field to rely on", () => {
    const c = normaliseProfitTableRow({
      contract_id: 4867502908,
      transaction_id: 10867502908,
      buy_price: 10,
      sell_price: 19.55,
      payout: 19.55,
      purchase_time: 1760000000,
      sell_time: 1760000060,
      underlying_symbol: "R_50",
      contract_type: "CALL",
    })!;
    expect(c.contract_id).toBe("4867502908");
    expect(c.symbol).toBe("R_50");
    expect(c.buy_price).toBe(10);
    expect(c.sell_price).toBe(19.55);
    expect(c.detail_fetched).toBe(false);
  });

  it("accepts numbers sent as strings", () => {
    const c = normaliseProfitTableRow({ contract_id: 1, buy_price: "10.50", sell_price: "0", sell_time: "1760000060" })!;
    expect(c.buy_price).toBe(10.5);
    expect(c.sell_price).toBe(0);
    expect(c.sell_time).toBe(1760000060);
  });

  it("drops contracts that are not closed or are malformed instead of storing guesses", () => {
    expect(normaliseProfitTableRow({ contract_id: 1, buy_price: 5, sell_price: 6, sell_time: null })).toBeNull();
    expect(normaliseProfitTableRow({ contract_id: 1, sell_time: 5 })).toBeNull();
    expect(normaliseProfitTableRow({ buy_price: 1, sell_price: 1, sell_time: 5 })).toBeNull();
  });
});

describe("mapDerivContractsToTrades", () => {
  it("computes P&L as sell_price - buy_price (profit_table has no profit field)", () => {
    const [t] = mapDerivContractsToTrades([contract()], CONN);
    expect(t).toMatchObject({
      broker: "deriv",
      broker_trade_id: "987654321",
      symbol: "R_10",
      side: "buy",
      pnl: 4.5,
      result: "win",
      stake: 10,
      contract_type: "CALL",
      entry_price: 6543.21,
      exit_price: 6550,
      duration_seconds: 300,
      volume: null,
      data_quality: "verified",
      source: "auto",
    });
    expect(t!.opened_at).toBe(new Date(1700000000 * 1000).toISOString());
    expect(t!.closed_at).toBe(new Date(1700000300 * 1000).toISOString());
  });

  it("kills float noise in P&L", () => {
    const [t] = mapDerivContractsToTrades([contract({ buy_price: 0.1, sell_price: 0.3 })], CONN);
    expect(t!.pnl).toBe(0.2);
  });

  it("classifies a lost PUT as a sell/loss and a zero P&L as breakeven", () => {
    const [loss] = mapDerivContractsToTrades([contract({ contract_type: "PUT", sell_price: 0 })], CONN);
    expect(loss!.side).toBe("sell");
    expect(loss!.result).toBe("loss");
    expect(loss!.pnl).toBe(-10);
    const [be] = mapDerivContractsToTrades([contract({ sell_price: 10 })], CONN);
    expect(be!.result).toBe("breakeven");
  });

  it("marks rows without a detail lookup 'partial' and leaves prices NULL (never 0)", () => {
    const [t] = mapDerivContractsToTrades([contract({ detail_fetched: false, entry_spot: null, exit_spot: null })], CONN);
    expect(t!.data_quality).toBe("partial");
    expect(t!.entry_price).toBeNull();
    expect(t!.exit_price).toBeNull();
    expect(t!.pnl).toBe(4.5); // the money is still real
  });

  it("is 'verified' even when the broker itself reports no spots, so it is not re-fetched forever", () => {
    const [t] = mapDerivContractsToTrades([contract({ entry_spot: null, exit_spot: null })], CONN);
    expect(t!.data_quality).toBe("verified");
  });

  it("carries account fields from the connection, not the contract", () => {
    const [t] = mapDerivContractsToTrades([contract()], CONN);
    expect(t!.created_by_id).toBe(CONN.created_by_id);
    expect(t!.account_id).toBe(CONN.account_id);
    expect(t!.account_type).toBe(CONN.account_type);
  });
});

describe("mapMt5DealsToTrades", () => {
  it("pairs an IN and OUT deal on the same positionId into one closed trade", () => {
    const trades = mapMt5DealsToTrades(
      [
        { positionId: "pos1", entryType: "DEAL_ENTRY_IN", type: "DEAL_TYPE_BUY", time: "2024-01-01T00:00:00Z", volume: 0.1, price: 1.1, symbol: "EURUSD" },
        { positionId: "pos1", entryType: "DEAL_ENTRY_OUT", type: "DEAL_TYPE_SELL", time: "2024-01-01T01:00:00Z", volume: 0.1, price: 1.105, profit: 50, commission: -2, swap: -0.5 },
      ],
      CONN
    );
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      broker: "mt5_exness",
      broker_trade_id: "pos1",
      symbol: "EURUSD",
      side: "buy",
      volume: 0.1,
      entry_price: 1.1,
      exit_price: 1.105,
      pnl: 50,
      fees: -2,
      swap: -0.5,
      result: "win",
      duration_seconds: 3600,
      data_quality: "verified",
    });
  });

  it("sums profit across partial closes instead of using only the first closing deal", () => {
    const [t] = mapMt5DealsToTrades(
      [
        { positionId: "p3", entryType: "DEAL_ENTRY_IN", type: "DEAL_TYPE_BUY", time: "2024-01-01T00:00:00Z", volume: 1, price: 100, symbol: "XAUUSD" },
        { positionId: "p3", entryType: "DEAL_ENTRY_OUT", type: "DEAL_TYPE_SELL", time: "2024-01-01T00:30:00Z", volume: 0.5, price: 102, profit: 20, commission: -1, swap: 0 },
        { positionId: "p3", entryType: "DEAL_ENTRY_OUT", type: "DEAL_TYPE_SELL", time: "2024-01-01T01:00:00Z", volume: 0.5, price: 104, profit: 10, commission: -1, swap: 0 },
      ],
      CONN
    );
    expect(t!.pnl).toBe(30);
    expect(t!.fees).toBe(-2);
    expect(t!.exit_price).toBe(103); // volume-weighted
    expect(t!.closed_at).toBe("2024-01-01T01:00:00.000Z"); // the LAST closing deal
  });

  it("does not turn a still-open position into a finished breakeven trade", () => {
    const trades = mapMt5DealsToTrades(
      [{ positionId: "open1", entryType: "DEAL_ENTRY_IN", type: "DEAL_TYPE_SELL", time: "2024-01-01T00:00:00Z", profit: 0, symbol: "EURUSD" }],
      CONN
    );
    expect(trades).toHaveLength(0);
  });

  it("ignores balance operations (deposits/withdrawals) — they are not trades", () => {
    const trades = mapMt5DealsToTrades([{ id: "dep1", type: "DEAL_TYPE_BALANCE", profit: 500, time: "2024-01-01T00:00:00Z" }], CONN);
    expect(trades).toHaveLength(0);
  });

  it("classifies net of commission and swap (a gross win can be a net loss)", () => {
    const [t] = mapMt5DealsToTrades(
      [
        { positionId: "p4", entryType: "DEAL_ENTRY_IN", type: "DEAL_TYPE_SELL", time: "2024-01-01T00:00:00Z", volume: 1, price: 1, symbol: "EURUSD" },
        { positionId: "p4", entryType: "DEAL_ENTRY_OUT", type: "DEAL_TYPE_BUY", time: "2024-01-01T00:10:00Z", volume: 1, price: 0.99, profit: 3, commission: -5, swap: 0 },
      ],
      CONN
    );
    expect(t!.side).toBe("sell");
    expect(t!.pnl).toBe(3);
    expect(t!.result).toBe("loss");
  });

  it("when the opening deal is outside the window: entry is NULL, side is inferred, row is partial", () => {
    const [t] = mapMt5DealsToTrades(
      [{ positionId: "p5", entryType: "DEAL_ENTRY_OUT", type: "DEAL_TYPE_SELL", time: "2024-01-02T00:00:00Z", volume: 1, price: 1.2, profit: 10, symbol: "GBPUSD" }],
      CONN
    );
    expect(t!.entry_price).toBeNull();
    expect(t!.opened_at).toBeNull();
    expect(t!.side).toBe("buy"); // a SELL deal closes a BUY position
    expect(t!.data_quality).toBe("partial");
  });

  it("uses the account currency it is given", () => {
    const [t] = mapMt5DealsToTrades(
      [
        { positionId: "p6", entryType: "DEAL_ENTRY_IN", type: "DEAL_TYPE_BUY", time: "2024-01-01T00:00:00Z", symbol: "EURUSD", volume: 1, price: 1 },
        { positionId: "p6", entryType: "DEAL_ENTRY_OUT", type: "DEAL_TYPE_SELL", time: "2024-01-01T00:01:00Z", volume: 1, price: 1, profit: 1 },
      ],
      CONN,
      "ZAR"
    );
    expect(t!.currency).toBe("ZAR");
  });
});

describe("backoff, throttle and write rules", () => {
  it("backs off exponentially and caps at 24h", () => {
    expect(backoffMs(1)).toBe(15 * 60 * 1000);
    expect(backoffMs(2)).toBe(30 * 60 * 1000);
    expect(backoffMs(3)).toBe(60 * 60 * 1000);
    expect(backoffMs(20)).toBe(24 * 60 * 60 * 1000);
  });

  const conn = (over = {}) => ({
    id: "c", created_by_id: "u", broker: "deriv" as const, account_id: "a", account_type: "live" as const,
    status: "connected" as const, last_synced_at: null, encrypted_token: "x", metaapi_account_id: null, server: null, ...over,
  });
  const now = Date.parse("2026-12-04T12:00:00Z");

  it("skips a connection synced in the last 10 minutes unless forced", () => {
    const recent = conn({ last_synced_at: new Date(now - 5 * 60000).toISOString() });
    expect(skipReason(recent, false, now)).toBe("recent");
    expect(skipReason(recent, true, now)).toBeNull();
    expect(skipReason(conn({ last_synced_at: new Date(now - 11 * 60000).toISOString() }), false, now)).toBeNull();
  });

  it("skips a connection that is still in failure/rate-limit backoff — and \"Sync now\" cannot bypass it", () => {
    const waiting = conn({ next_retry_at: new Date(now + 60000).toISOString() });
    expect(skipReason(waiting, false, now)).toBe("backoff");
    expect(skipReason(waiting, true, now)).toBe("backoff");
    expect(skipReason(conn({ next_retry_at: new Date(now - 1000).toISOString() }), true, now)).toBeNull(); // expired
  });

  it("rate-limit backoff grows 2m, 4m, 8m… capped at 6h, and never undercuts Deriv's Retry-After", () => {
    expect(rateLimitBackoffMs(1, null)).toBe(2 * 60 * 1000);
    expect(rateLimitBackoffMs(2, null)).toBe(4 * 60 * 1000);
    expect(rateLimitBackoffMs(3, null)).toBe(8 * 60 * 1000);
    expect(rateLimitBackoffMs(30, null)).toBe(6 * 60 * 60 * 1000);
    expect(rateLimitBackoffMs(1, 900)).toBe(900 * 1000);
    expect(rateLimitBackoffMs(1, 5)).toBe(2 * 60 * 1000);
  });

  it("never rewrites a verified row, and never lets a worse row replace a better one", () => {
    const [verified] = mapDerivContractsToTrades([contract({ contract_id: "1" })], CONN);
    const [partial] = mapDerivContractsToTrades([contract({ contract_id: "2", detail_fetched: false })], CONN);
    const existing = new Map([["1", "verified"], ["2", "imported"], ["3", "legacy"]]);
    expect(filterWritable([verified!], existing)).toHaveLength(0); // verified stays as is
    expect(filterWritable([partial!], existing)).toHaveLength(0); // partial can't replace imported
    expect(filterWritable([{ ...partial!, broker_trade_id: "3" }], existing)).toHaveLength(1); // legacy gets upgraded
    expect(filterWritable([{ ...partial!, broker_trade_id: "new" }], existing)).toHaveLength(1);
  });
});
