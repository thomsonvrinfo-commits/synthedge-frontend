// Exercises the REAL WebSocket code path of liveDerivClient (openSocket + paging + detail lookups)
// against a scripted fake socket that behaves like Deriv's new API: JSON in, JSON out, `req_id`
// echoed on every response, `error` objects for failures.

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { liveDerivClient, derivTimers } from "./derivClient";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; vi.useRealTimers(); });

type Handler = (req: Record<string, any>) => Record<string, any> | "silent" | "close" | undefined;

class FakeSocket {
  listeners: Record<string, Array<(e: any) => void>> = {};
  sent: Array<Record<string, any>> = [];
  accepted = false;
  closed = false;
  constructor(private handler: Handler, private delayFor: (req: any) => number = () => 0) {}
  accept() { this.accepted = true; }
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners[type] ||= []).push(fn); }
  private emit(type: string, e: any) { for (const fn of this.listeners[type] ?? []) fn(e); }
  send(data: string) {
    const req = JSON.parse(data);
    this.sent.push(req);
    const out = this.handler(req);
    if (out === "silent" || out === undefined) return;
    if (out === "close") { setTimeout(() => this.emit("close", {}), 0); return; }
    setTimeout(() => this.emit("message", { data: JSON.stringify({ echo_req: req, req_id: req.req_id, ...out }) }), this.delayFor(req));
  }
  close() { this.closed = true; }
}

const OTP = { data: { url: "wss://api.derivws.com/trading/v1/options/ws/real?otp=ONETIME" } };

function install(socket: FakeSocket) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    calls.push(url);
    if (url.includes("/otp")) return new Response(JSON.stringify(OTP), { status: 200, headers: { "Content-Type": "application/json" } });
    // the WebSocket upgrade: Workers return a response carrying `.webSocket`
    return { status: 101, ok: false, headers: new Headers(), text: async () => "", webSocket: socket } as unknown as Response;
  }) as typeof fetch;
  return calls;
}

const row = (id: number, over: Record<string, unknown> = {}) => ({
  contract_id: id, transaction_id: id + 1_000_000, buy_price: 10, sell_price: 14.5, payout: 19.5,
  purchase_time: 1_760_000_000 + id, sell_time: 1_760_000_060 + id, underlying_symbol: "R_10", contract_type: "CALL", ...over,
});

describe("liveDerivClient.fetchClosedContracts over a real-shaped WebSocket", () => {
  it("opens the socket from the OTP URL (https scheme + Upgrade header), accepts it, and closes it afterwards", async () => {
    const socket = new FakeSocket(() => ({ msg_type: "profit_table", profit_table: { count: 0, transactions: [] } }));
    const calls = install(socket);
    await liveDerivClient.fetchClosedContracts("tok", "DOT1", 100, 200, { detailLimit: 0 });
    expect(calls[0]).toContain("/otp");
    expect(calls[1]).toBe("https://api.derivws.com/trading/v1/options/ws/real?otp=ONETIME");
    expect(socket.accepted).toBe(true);
    expect(socket.closed).toBe(true);
  });

  it("sends a correct profit_table request (documented field names) and nothing else when detailLimit is 0", async () => {
    const socket = new FakeSocket(() => ({ msg_type: "profit_table", profit_table: { count: 1, transactions: [row(1)] } }));
    install(socket);
    const out = await liveDerivClient.fetchClosedContracts("tok", "DOT1", 1_759_999_999.7, 1_760_100_000, { detailLimit: 0 });
    expect(socket.sent).toHaveLength(1);
    expect(socket.sent[0]).toMatchObject({ profit_table: 1, description: 1, sort: "ASC", limit: 500, offset: 0, date_from: "1759999999", date_to: "1760100000" });
    expect(typeof socket.sent[0]!.req_id).toBe("number");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ contract_id: "1", symbol: "R_10", contract_type: "CALL", buy_price: 10, sell_price: 14.5, detail_fetched: false, entry_spot: null });
    expect(socket.sent.some((r) => "proposal_open_contract" in r)).toBe(false);
  });

  it("pages through profit_table until a short page, with increasing offsets", async () => {
    const socket = new FakeSocket((req) => {
      const start = req.offset as number;
      const n = start === 0 ? 500 : start === 500 ? 500 : 3;
      return { msg_type: "profit_table", profit_table: { count: n, transactions: Array.from({ length: n }, (_, i) => row(start + i + 1)) } };
    });
    install(socket);
    const out = await liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 9_999_999_999, { detailLimit: 0 });
    expect(socket.sent.map((r) => r.offset)).toEqual([0, 500, 1000]);
    expect(out).toHaveLength(1003);
    expect(new Set(out.map((c) => c.contract_id)).size).toBe(1003); // no duplicates across pages
  });

  it("looks up entry/exit spots with proposal_open_contract for wanted contracts only, matching out-of-order replies by req_id", async () => {
    const socket = new FakeSocket(
      (req) => {
        if (req.profit_table) return { msg_type: "profit_table", profit_table: { count: 3, transactions: [row(1), row(2), row(3)] } };
        if (req.proposal_open_contract) {
          const id = req.contract_id as number;
          return { msg_type: "proposal_open_contract", proposal_open_contract: { contract_id: id, entry_spot: `${id}00.5`, exit_spot: `${id}01.25`, underlying_symbol: "R_10" } };
        }
      },
      // contract 1 answers LAST, contract 3 FIRST: replies arrive out of order
      (req) => (req.proposal_open_contract ? (4 - (req.contract_id as number)) * 5 : 0)
    );
    install(socket);
    const out = await liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 9, { detailLimit: 10, wantDetail: (id) => id !== "2" });
    const pocs = socket.sent.filter((r) => r.proposal_open_contract).map((r) => r.contract_id);
    expect(pocs.sort()).toEqual([1, 3]); // 2 is already verified: skipped
    const byId = Object.fromEntries(out.map((c) => [c.contract_id, c]));
    expect(byId["1"]).toMatchObject({ entry_spot: 100.5, exit_spot: 101.25, detail_fetched: true }); // strings coerced to numbers
    expect(byId["3"]).toMatchObject({ entry_spot: 300.5, exit_spot: 301.25, detail_fetched: true });
    expect(byId["2"]).toMatchObject({ entry_spot: null, detail_fetched: false });
  });

  it("respects detailLimit (never more lookups than asked for)", async () => {
    const socket = new FakeSocket((req) =>
      req.profit_table
        ? { msg_type: "profit_table", profit_table: { count: 5, transactions: [1, 2, 3, 4, 5].map((i) => row(i)) } }
        : { msg_type: "proposal_open_contract", proposal_open_contract: { entry_spot: 1, exit_spot: 2 } }
    );
    install(socket);
    const out = await liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 9, { detailLimit: 2 });
    expect(socket.sent.filter((r) => r.proposal_open_contract)).toHaveLength(2);
    expect(out.filter((c) => c.detail_fetched)).toHaveLength(2);
  });

  it("a failed detail lookup leaves THAT contract partial and does not fail the run", async () => {
    const socket = new FakeSocket((req) => {
      if (req.profit_table) return { msg_type: "profit_table", profit_table: { count: 2, transactions: [row(1), row(2)] } };
      if (req.contract_id === 1) return { msg_type: "proposal_open_contract", error: { code: "RateLimit", message: "Too many requests" } };
      return { msg_type: "proposal_open_contract", proposal_open_contract: { entry_spot: 5, exit_spot: 6 } };
    });
    install(socket);
    const out = await liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 9, { detailLimit: 10 });
    const byId = Object.fromEntries(out.map((c) => [c.contract_id, c]));
    expect(byId["1"]).toMatchObject({ detail_fetched: false, entry_spot: null, sell_price: 14.5 });
    expect(byId["2"]).toMatchObject({ detail_fetched: true, entry_spot: 5, exit_spot: 6 });
  });

  it("a Deriv error on profit_table rejects with Deriv's message, and the socket is still closed", async () => {
    const socket = new FakeSocket(() => ({ msg_type: "profit_table", error: { code: "InputValidationFailed", message: "Input validation failed: date_from" } }));
    install(socket);
    await expect(liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 9, { detailLimit: 0 })).rejects.toThrow("Input validation failed");
    expect(socket.closed).toBe(true);
  });

  it("the socket closing before Deriv replies rejects promptly (no 20s hang)", async () => {
    const socket = new FakeSocket(() => "close");
    install(socket);
    await expect(liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 9, { detailLimit: 0 })).rejects.toThrow(/closed/i);
    expect(socket.closed).toBe(true);
  });

  it("a reply that never arrives times out (20s) instead of hanging the sync forever", async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket(() => "silent");
    install(socket);
    const p = liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 9, { detailLimit: 0 });
    const assertion = expect(p).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(21_000);
    await assertion;
    expect(socket.closed).toBe(true);
  });

  it("skips rows that are not closed or malformed instead of storing guesses", async () => {
    const socket = new FakeSocket(() => ({
      msg_type: "profit_table",
      profit_table: { count: 3, transactions: [row(1), row(2, { sell_time: null }), { buy_price: 1 }] },
    }));
    install(socket);
    const out = await liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 9, { detailLimit: 0 });
    expect(out.map((c) => c.contract_id)).toEqual(["1"]);
  });

  it("works with the replies' echo_req.req_id even if a top-level req_id were absent", async () => {
    const socket = new FakeSocket(() => ({ msg_type: "profit_table", profit_table: { count: 1, transactions: [row(7)] } }));
    const origEmit = (socket as any).emit.bind(socket);
    (socket as any).emit = (type: string, e: any) => {
      if (type === "message") { const m = JSON.parse(e.data); delete m.req_id; e = { data: JSON.stringify(m) }; }
      origEmit(type, e);
    };
    install(socket);
    const out = await liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 9, { detailLimit: 0 });
    expect(out).toHaveLength(1);
  });
});
