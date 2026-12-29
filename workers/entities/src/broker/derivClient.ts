// Deriv client — NEW Deriv API (api.derivws.com).
//
// The legacy `ws.derivws.com/websockets/v3` + `authorize` flow no longer
// works (it answers HTTP 520, which is what "WebSocket upgrade failed" was).
// The new flow, per developers.deriv.com:
//
//   1. REST  GET  https://api.derivws.com/trading/v1/options/accounts
//            Authorization: Bearer <PAT>, Deriv-App-ID: <your app id>
//      Both REST endpoints declare the OAuth/PAT scope `trade` (Deriv has no read-only
//      scope for them); a valid token without it gets HTTP 403.
//   2. REST  POST https://api.derivws.com/trading/v1/options/accounts/{id}/otp
//            -> { data: { url: "wss://api.derivws.com/.../ws/real?otp=..." } }
//      The OTP is single-use and expires in ~2 minutes, so we request a fresh
//      one for EVERY sync run and never keep a socket open between runs.
//   3. WS    connect to that url and send requests directly. There is NO
//      authorize message on the socket.
//
// What we read:
//   - profit_table (description:1): the authoritative list of closed
//     contracts. NOTE it has no `profit` field — profit = sell_price - buy_price.
//   - proposal_open_contract {contract_id}: per-contract entry_spot/exit_spot
//     (not in profit_table). Fetched only for contracts we don't yet have
//     verified data for, capped per run; the rest stay 'partial' and are
//     upgraded by later runs.
//
// The DerivClient interface exists so all sync/mapping logic is unit-tested
// with a fake; the wire code below needs one smoke test against a real Deriv
// account after deploy (this sandbox cannot reach api.derivws.com).
//
// Workers connect to external WebSockets with fetch() + `Upgrade: websocket`
// (https:// scheme), not the WebSocket constructor.

export interface DerivAccount {
  account_id: string;
  is_virtual: boolean;
  currency?: string;
}

/** One closed contract, normalised from profit_table (+ optional detail lookup). */
export interface DerivContract {
  contract_id: string;
  transaction_id: string | null;
  symbol: string | null;
  contract_type: string | null;
  buy_price: number;
  sell_price: number;
  payout: number | null;
  purchase_time: number | null; // epoch seconds
  sell_time: number | null; // epoch seconds
  currency: string | null;
  entry_spot: number | null;
  exit_spot: number | null;
  /** true when proposal_open_contract was successfully read for this contract */
  detail_fetched: boolean;
  /** raw profit_table row (+ detail) kept for audit */
  raw: unknown;
}

export interface FetchContractsOptions {
  /** Return true for contracts we still need entry/exit spots for. */
  wantDetail?: (contractId: string) => boolean;
  /** Max proposal_open_contract lookups this run (0 = profit_table only). */
  detailLimit: number;
}

export interface DerivClient {
  /** Lists the token's Options accounts (and whether each is demo). Throws DerivAuthError on a bad token. */
  listAccounts(token: string): Promise<DerivAccount[]>;
  /** Closed contracts with sell_time in [sinceSec, untilSec]. */
  fetchClosedContracts(
    token: string,
    accountId: string,
    sinceSec: number,
    untilSec: number,
    opts: FetchContractsOptions
  ): Promise<DerivContract[]>;
}

/** Credentials are wrong/expired/under-scoped — retrying will not help. */
export class DerivAuthError extends Error {
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = "DerivAuthError";
  }
}

/**
 * Deriv said "too many requests" (HTTP 429). Temporary by definition: the connection stays
 * connected and the sync is simply deferred until `retryAfterSec` (or our own backoff) has passed.
 */
export class DerivRateLimitError extends Error {
  readonly permanent = false;
  readonly rateLimited = true;
  constructor(message: string, readonly retryAfterSec: number | null) {
    super(message);
    this.name = "DerivRateLimitError";
  }
}

/** Parses a Retry-After header: delta-seconds or an HTTP date. Returns whole seconds or null. */
export function parseRetryAfter(value: string | null | undefined, nowMs = Date.now()): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - nowMs) / 1000)) : null;
}

// Mutable so tests can run without real waiting.
export const derivTimers = {
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

// A 429 is retried at most ONCE inside a single sync (with a brand-new OTP, because an OTP is
// single-use), and only when Deriv asks for a short wait. Anything longer is deferred to the
// scheduler instead of holding the request open or hammering a limiter.
const MAX_CONNECT_ATTEMPTS = 2;
const MAX_INLINE_WAIT_SEC = 10;
const DEFAULT_INLINE_WAIT_SEC = 3;

// -- configuration -------------------------------------------------------------

// New-API app ids are alphanumeric strings (e.g. "34Bcz…"), not just digits.
let derivAppId = "1089";
export function configureDerivAppId(id?: string): void {
  if (id && /^[A-Za-z0-9_-]+$/.test(id)) derivAppId = id;
}
export function getDerivAppId(): string {
  return derivAppId;
}

const API_BASE = "https://api.derivws.com";
const REQUEST_TIMEOUT_MS = 20000;
const PAGE_SIZE = 500; // profit_table max
const MAX_PAGES = 10;

// -- small helpers ---------------------------------------------------------------

/** Deriv's new API returns many numbers as strings. */
function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

async function restJson(path: string, method: "GET" | "POST", token: string, step: string): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let resp: Response;
  try {
    resp = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Deriv-App-ID": derivAppId,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
    });
  } catch (e) {
    throw new Error(e instanceof Error && e.name === "AbortError" ? `Deriv request timed out (${step})` : `Deriv request failed (${step}): ${String(e)}`);
  } finally {
    clearTimeout(timer);
  }

  const body: any = await resp.json().catch(() => null);
  if (resp.ok) return body;

  // Deriv's own error code + message, so a failure says WHICH step failed and WHY
  // (never the token, which is only ever in the request header).
  const first = body?.errors?.[0] ?? body?.error;
  const detail = [first?.code, first?.message].filter(Boolean).join(": ") || "no detail returned";
  const where = `${step} → HTTP ${resp.status} (${detail})`;

  if (resp.status === 429) {
    const retryAfter = parseRetryAfter(resp.headers.get("Retry-After"));
    throw new DerivRateLimitError(
      `Deriv is rate limiting requests at ${where}${retryAfter !== null ? `; it asked us to wait ${retryAfter}s` : ""}. SynthEdge will retry automatically.`,
      retryAfter
    );
  }
  if (resp.status === 403) {
    // Per developers.deriv.com a valid token that lacks the scope an endpoint declares is rejected with 403.
    // Both endpoints we need (list accounts, issue WebSocket OTP) declare the `trade` scope, and Deriv
    // has no read-only scope for them.
    throw new DerivAuthError(
      `Deriv refused this token at ${where}. Deriv's account and history endpoints require the token to include the "Trade" scope — create a new Personal Access Token with Trade enabled (SynthEdge only reads closed trades and never places trades).`
    );
  }
  if (resp.status === 401) {
    throw new DerivAuthError(
      `Deriv did not accept this token at ${where}. Check that it was copied completely, has not expired or been deleted, and was created for the same Deriv app. Create it at developers.deriv.com → Dashboard → API tokens (a token from the API-token page inside the Deriv trading site is the older kind and is not accepted).`
    );
  }
  throw new Error(`Deriv API error at ${where}`);
}

async function requestOtpUrl(token: string, accountId: string): Promise<string> {
  const body = await restJson(`/trading/v1/options/accounts/${encodeURIComponent(accountId)}/otp`, "POST", token, "WebSocket OTP");
  const url: unknown = body?.data?.url;
  if (typeof url !== "string" || !url.startsWith("wss://")) throw new Error("Deriv did not return a WebSocket URL");
  return url;
}

// -- WebSocket session -------------------------------------------------------------

interface DerivSocket {
  /** Sends one request and resolves with the matching response (by req_id). */
  request(payload: Record<string, unknown>): Promise<any>;
  close(): void;
}

async function openSocket(otpUrl: string): Promise<DerivSocket> {
  const resp = await fetch(otpUrl.replace(/^wss:/, "https:"), { headers: { Upgrade: "websocket" } });
  const ws = resp.webSocket;
  if (!ws) {
    // The upgrade was refused with a normal HTTP response. Say exactly what Deriv said
    // (status, Retry-After, a short body excerpt) — never the URL, which contains the OTP.
    const retryAfter = parseRetryAfter(resp.headers.get("Retry-After"));
    const excerpt = (await resp.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
    const where = `WebSocket upgrade → HTTP ${resp.status}${excerpt ? ` (${excerpt})` : ""}`;
    if (resp.status === 429) {
      throw new DerivRateLimitError(
        `Deriv is rate limiting connections at ${where}${retryAfter !== null ? `; it asked us to wait ${retryAfter}s` : ""}. SynthEdge will retry automatically.`,
        retryAfter
      );
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new DerivAuthError(`Deriv refused the connection at ${where}. Reconnect your Deriv account with a fresh token.`);
    }
    throw new Error(`Deriv ${where}`);
  }
  ws.accept();

  let nextReqId = 1;
  const pending = new Map<number, { resolve: (m: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  const failAll = (err: Error) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(err);
      pending.delete(id);
    }
  };

  ws.addEventListener("message", (event: MessageEvent) => {
    let msg: any;
    try {
      msg = JSON.parse(typeof event.data === "string" ? event.data : "");
    } catch {
      return;
    }
    const id = typeof msg?.req_id === "number" ? msg.req_id : msg?.echo_req?.req_id;
    const p = typeof id === "number" ? pending.get(id) : undefined;
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message || msg.error.code || "Deriv error"));
    else p.resolve(msg);
  });
  ws.addEventListener("close", () => failAll(new Error("Deriv WebSocket closed before responding")));
  ws.addEventListener("error", () => failAll(new Error("Deriv WebSocket error")));

  return {
    request(payload) {
      return new Promise((resolve, reject) => {
        const id = nextReqId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Deriv request timed out"));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        try {
          ws.send(JSON.stringify({ ...payload, req_id: id }));
        } catch (e) {
          pending.delete(id);
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },
    close() {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    },
  };
}

// -- normalisation (pure, exported for tests) -----------------------------------------

export function normaliseProfitTableRow(row: any): DerivContract | null {
  const contractId = row?.contract_id ?? row?.transaction_id;
  if (contractId === null || contractId === undefined) return null;
  const sellTime = num(row.sell_time);
  const buy = num(row.buy_price);
  const sell = num(row.sell_price);
  // Not closed (or malformed): never store as a finished trade.
  if (sellTime === null || buy === null || sell === null) return null;
  return {
    contract_id: String(contractId),
    transaction_id: row.transaction_id != null ? String(row.transaction_id) : null,
    symbol: typeof row.underlying_symbol === "string" && row.underlying_symbol ? row.underlying_symbol : null,
    contract_type: typeof row.contract_type === "string" && row.contract_type ? row.contract_type : null,
    buy_price: buy,
    sell_price: sell,
    payout: num(row.payout),
    purchase_time: num(row.purchase_time),
    sell_time: sellTime,
    currency: typeof row.currency === "string" ? row.currency : null,
    entry_spot: null,
    exit_spot: null,
    detail_fetched: false,
    raw: row,
  };
}

/** OTP + WebSocket, with one controlled retry on a short rate limit. Each attempt uses a fresh OTP. */
async function connectWithRetry(token: string, accountId: string): Promise<DerivSocket> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt++) {
    try {
      return await openSocket(await requestOtpUrl(token, accountId));
    } catch (e) {
      lastError = e;
      if (!(e instanceof DerivRateLimitError) || attempt === MAX_CONNECT_ATTEMPTS) throw e;
      const waitSec = e.retryAfterSec ?? DEFAULT_INLINE_WAIT_SEC;
      if (waitSec > MAX_INLINE_WAIT_SEC) throw e; // long limit: defer to the scheduler, don't hold the request
      await derivTimers.sleep(waitSec * 1000 + Math.floor(Math.random() * 500));
    }
  }
  throw lastError;
}

// -- live client ------------------------------------------------------------------------

export const liveDerivClient: DerivClient = {
  async listAccounts(token) {
    // One call. The response says whether each account is demo or real, so no OTP is
    // requested at connect time (an OTP is only requested when a sync actually runs).
    const body = await restJson("/trading/v1/options/accounts", "GET", token, "list accounts");
    const rows: any[] = Array.isArray(body?.data) ? body.data : [];
    const accounts: DerivAccount[] = [];
    for (const r of rows) {
      const id = r?.account_id;
      if (typeof id !== "string" || !id) continue;
      if (r.status === "inactive") continue;
      accounts.push({
        account_id: id,
        is_virtual: r.account_type === "demo",
        currency: typeof r.currency === "string" ? r.currency : undefined,
      });
    }
    return accounts;
  },

  async fetchClosedContracts(token, accountId, sinceSec, untilSec, opts) {
    const socket = await connectWithRetry(token, accountId);
    try {
      const contracts = new Map<string, DerivContract>();

      for (let page = 0; page < MAX_PAGES; page++) {
        const msg = await socket.request({
          profit_table: 1,
          description: 1,
          sort: "ASC",
          limit: PAGE_SIZE,
          offset: page * PAGE_SIZE,
          date_from: String(Math.max(0, Math.floor(sinceSec))),
          date_to: String(Math.floor(untilSec)),
        });
        const rows: any[] = msg?.profit_table?.transactions ?? [];
        for (const row of rows) {
          const c = normaliseProfitTableRow(row);
          if (c) contracts.set(c.contract_id, c);
        }
        if (rows.length < PAGE_SIZE) break;
      }

      if (opts.detailLimit > 0) {
        const wanted = [...contracts.values()]
          .filter((c) => (opts.wantDetail ? opts.wantDetail(c.contract_id) : true))
          .slice(0, opts.detailLimit);
        // Pipelined: responses are matched by req_id, so these run concurrently.
        await Promise.all(
          wanted.map(async (c) => {
            try {
              const msg = await socket.request({ proposal_open_contract: 1, contract_id: Number(c.contract_id) });
              const poc = msg?.proposal_open_contract;
              if (!poc) return;
              c.entry_spot = num(poc.entry_spot);
              c.exit_spot = num(poc.exit_spot);
              if (!c.symbol && typeof poc.underlying_symbol === "string") c.symbol = poc.underlying_symbol;
              if (!c.contract_type && typeof poc.contract_type === "string") c.contract_type = poc.contract_type;
              if (!c.currency && typeof poc.currency === "string") c.currency = poc.currency;
              c.detail_fetched = true;
              c.raw = { transaction: c.raw, detail: poc };
            } catch {
              /* stays partial; retried on a later run */
            }
          })
        );
      }

      return [...contracts.values()];
    } finally {
      socket.close();
    }
  },
};
