import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { liveDerivClient, DerivAuthError, configureDerivAppId } from "./derivClient";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; vi.restoreAllMocks(); });

function stubFetch(handler: (url: string, init: RequestInit) => { status: number; body: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = handler(url, init);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

describe("liveDerivClient.listAccounts (REST wire behaviour)", () => {
  it("sends the PAT as Bearer plus the Deriv-App-ID header, makes ONE call, and reads demo/real from account_type", async () => {
    configureDerivAppId("MyAppId123");
    const calls = stubFetch(() => ({
      status: 200,
      body: { data: [
        { account_id: "DOT900", account_type: "real", currency: "USD", status: "active" },
        { account_id: "DOT901", account_type: "demo", currency: "USD", status: "active" },
        { account_id: "DOT902", account_type: "real", currency: "USD", status: "inactive" },
      ] },
    }));
    const accounts = await liveDerivClient.listAccounts("secret-pat");
    expect(calls).toHaveLength(1); // no OTP probing at connect time
    expect(calls[0]!.url).toBe("https://api.derivws.com/trading/v1/options/accounts");
    expect((calls[0]!.init.headers as Record<string, string>)["Authorization"]).toBe("Bearer secret-pat");
    expect((calls[0]!.init.headers as Record<string, string>)["Deriv-App-ID"]).toBe("MyAppId123");
    expect(accounts).toEqual([
      { account_id: "DOT900", is_virtual: false, currency: "USD" },
      { account_id: "DOT901", is_virtual: true, currency: "USD" },
    ]);
  });

  it("403 → DerivAuthError naming the step, Deriv's code and the Trade scope — and never the token", async () => {
    stubFetch(() => ({ status: 403, body: { errors: [{ status: 403, code: "PermissionDenied", message: "Insufficient scope" }] } }));
    const err = await liveDerivClient.listAccounts("super-secret-token-value").catch((e) => e);
    expect(err).toBeInstanceOf(DerivAuthError);
    expect(err.message).toContain("list accounts");
    expect(err.message).toContain("HTTP 403");
    expect(err.message).toContain("PermissionDenied");
    expect(err.message).toContain("Trade");
    expect(err.message).not.toContain("super-secret-token-value");
  });

  it("401 → DerivAuthError that points at token/app-id problems, not scopes", async () => {
    stubFetch(() => ({ status: 401, body: { errors: [{ status: 401, code: "Unauthorized", message: "Invalid or missing authentication credentials" }] } }));
    const err = await liveDerivClient.listAccounts("x").catch((e) => e);
    expect(err).toBeInstanceOf(DerivAuthError);
    expect(err.message).toContain("HTTP 401");
    expect(err.message).toContain("same Deriv app");
    expect(err.message).toContain("developers.deriv.com");
  });

  it("a 5xx is a normal (retryable) error, not a permanent auth error", async () => {
    stubFetch(() => ({ status: 504, body: {} }));
    const err = await liveDerivClient.listAccounts("x").catch((e) => e);
    expect(err).not.toBeInstanceOf(DerivAuthError);
    expect(err.message).toContain("HTTP 504");
  });
});

// ---------------------------------------------------------------------------------------------
// HTTP 429 handling (Deriv rate limits): REST + WebSocket upgrade
// ---------------------------------------------------------------------------------------------
import { DerivRateLimitError, derivTimers, parseRetryAfter } from "./derivClient";

const OTP_OK = { data: { url: "wss://api.derivws.com/trading/v1/options/ws/real?otp=SECRETOTP" } };

/** Scripted fetch: each call takes the next response in `script`; records every call. */
function scriptFetch(script: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Array<{ url: string }> = [];
  let i = 0;
  globalThis.fetch = (async (url: string) => {
    calls.push({ url });
    const r = script[Math.min(i++, script.length - 1)]!;
    return new Response(r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body), {
      status: r.status,
      headers: { "Content-Type": "application/json", ...(r.headers ?? {}) },
    });
  }) as typeof fetch;
  return calls;
}

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates, and ignores junk", () => {
    expect(parseRetryAfter("30")).toBe(30);
    expect(parseRetryAfter("1.2")).toBe(2);
    expect(parseRetryAfter("Wed, 09 Dec 2026 10:00:30 GMT", Date.parse("Wed, 09 Dec 2026 10:00:00 GMT"))).toBe(30);
    expect(parseRetryAfter("nonsense")).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe("HTTP 429 handling", () => {
  const sleeps: number[] = [];
  const realSleep = derivTimers.sleep;
  beforeEach(() => {
    sleeps.length = 0;
    derivTimers.sleep = async (ms: number) => { sleeps.push(ms); };
  });
  afterEach(() => { derivTimers.sleep = realSleep; });

  const fetchContracts = () =>
    liveDerivClient.fetchClosedContracts("tok", "DOT1", 0, 10, { detailLimit: 0 });

  it("REST 429 → DerivRateLimitError carrying Retry-After (temporary, not an auth failure)", async () => {
    scriptFetch([{ status: 429, headers: { "Retry-After": "45" }, body: { errors: [{ code: "RateLimit", message: "Too many requests" }] } }]);
    const err = await liveDerivClient.listAccounts("tok").catch((e) => e);
    expect(err).toBeInstanceOf(DerivRateLimitError);
    expect(err).not.toBeInstanceOf(DerivAuthError);
    expect(err.retryAfterSec).toBe(45);
    expect(err.message).toContain("list accounts");
    expect(err.message).toContain("45s");
  });

  it("WebSocket upgrade 429 with a SHORT Retry-After: waits once, then retries with a FRESH OTP (max 2 attempts)", async () => {
    // OTP, upgrade 429 (Retry-After 2), OTP again, upgrade 429 again
    const calls = scriptFetch([
      { status: 200, body: OTP_OK },
      { status: 429, headers: { "Retry-After": "2" }, body: "slow down" },
      { status: 200, body: OTP_OK },
      { status: 429, headers: { "Retry-After": "2" }, body: "slow down" },
    ]);
    const err = await fetchContracts().catch((e) => e);
    expect(err).toBeInstanceOf(DerivRateLimitError);
    expect(calls).toHaveLength(4); // never a third attempt: no hammering
    expect(calls.filter((c) => c.url.includes("/otp"))).toHaveLength(2); // an OTP is single-use
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]!).toBeGreaterThanOrEqual(2000);
    expect(sleeps[0]!).toBeLessThan(2600);
  });

  it("with no Retry-After it waits a default few seconds before the single retry", async () => {
    scriptFetch([{ status: 200, body: OTP_OK }, { status: 429, body: "" }, { status: 200, body: OTP_OK }, { status: 429, body: "" }]);
    await fetchContracts().catch(() => {});
    expect(sleeps[0]!).toBeGreaterThanOrEqual(3000);
  });

  it("a LONG Retry-After is not waited out inside the request: it is deferred to the scheduler (no retry)", async () => {
    const calls = scriptFetch([{ status: 200, body: OTP_OK }, { status: 429, headers: { "Retry-After": "120" }, body: "" }]);
    const err = await fetchContracts().catch((e) => e);
    expect(err).toBeInstanceOf(DerivRateLimitError);
    expect(err.retryAfterSec).toBe(120);
    expect(calls).toHaveLength(2);
    expect(sleeps).toHaveLength(0);
  });

  it("an upgrade refused with 401/403 is a permanent auth error and is not retried", async () => {
    const calls = scriptFetch([{ status: 200, body: OTP_OK }, { status: 401, body: "bad otp" }]);
    const err = await fetchContracts().catch((e) => e);
    expect(err).toBeInstanceOf(DerivAuthError);
    expect(calls).toHaveLength(2);
  });

  it("an upgrade refused with another status reports it plainly and never leaks the OTP", async () => {
    scriptFetch([{ status: 200, body: OTP_OK }, { status: 502, body: "bad gateway" }]);
    const err = await fetchContracts().catch((e) => e);
    expect(err.message).toContain("HTTP 502");
    expect(err.message).toContain("bad gateway");
    expect(err.message).not.toContain("SECRETOTP");
    expect(err).not.toBeInstanceOf(DerivRateLimitError);
  });

  it("the OTP request itself being rate limited is also a temporary, retried-once condition", async () => {
    const calls = scriptFetch([
      { status: 429, headers: { "Retry-After": "1" }, body: {} },
      { status: 429, headers: { "Retry-After": "1" }, body: {} },
    ]);
    const err = await fetchContracts().catch((e) => e);
    expect(err).toBeInstanceOf(DerivRateLimitError);
    expect(calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
  });
});
