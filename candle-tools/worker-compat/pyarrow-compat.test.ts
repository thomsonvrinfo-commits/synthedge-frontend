// Proves the REAL candles worker reads parquet written by the Python candle tools.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createFakeD1, createFakeR2, createFakeKV } from "../../shared/src/test-utils/fakeD1";
import type { Env } from "@synthedge/shared";
import { signAccessToken, ulid, nowIso, activatePremium } from "@synthedge/shared";
import worker from "./index";

const FIX = "/tmp/compat_fixtures";
const JWT_SECRET = "test-secret-do-not-use-in-prod";
const SCHEMA_PATH = path.resolve(__dirname, "../../../db/migrations");
const expected: Record<string, number[][]> = JSON.parse(fs.readFileSync(`${FIX}/expected.json`, "utf8"));

function makeEnv(): Env {
  const env = { DB: createFakeD1(SCHEMA_PATH), BUCKET: createFakeR2(), KV: createFakeKV(), JWT_SECRET, APP_BASE_URL: "http://localhost" } as Env;
  const r2 = env.BUCKET as unknown as { __put: (k: string, b: ArrayBuffer) => void };
  for (const key of Object.keys(expected)) {
    const b = fs.readFileSync(`${FIX}/${key}`);
    r2.__put(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  }
  return env;
}
async function premiumToken(env: Env) {
  const id = ulid(); const now = nowIso();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, role, plan, subscription_status, trial_end_date, created_date, updated_date) VALUES (?, ?, NULL, 'user', 'FREE', 'EXPIRED', NULL, ?, ?)`).bind(id, `${id}@example.com`, now, now).run();
  await activatePremium(env, id, "user", { billingCycle: "monthly", paymentMethod: "paynow", periodDays: 30 });
  return signAccessToken({ sub: id, role: "user" }, JWT_SECRET, 900);
}
function req(token: string, q: Record<string, string>) {
  const url = new URL("http://localhost/candles");
  Object.entries(q).forEach(([k, v]) => url.searchParams.set(k, v));
  return new Request(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
}
const rowsFor = (keys: string[]) => keys.flatMap((k) => expected[k]).sort((a, b) => a[0] - b[0]);

const CASES = [
  { name: "converter-written file, standard instrument", symbol: "Volatility 50 Index", keys: ["volatility-50/m1/2026-07.parquet"] },
  { name: "updater-written files across a month rollover, (1s) instrument", symbol: "Volatility 90 (1s) Index",
    keys: ["volatility-90/s1/2026-07.parquet", "volatility-90/s1/2026-08.parquet"] },
];

describe("real candles worker reads files produced by the Python tools", () => {
  for (const c of CASES) {
    it(`${c.name}: every candle returns exactly as written`, async () => {
      const env = makeEnv();
      const token = await premiumToken(env);
      const rows = rowsFor(c.keys);
      const from = Math.floor(rows[0][0] / 1e6), to = Math.floor(rows[rows.length - 1][0] / 1e6);
      const res = await worker.fetch(req(token, { symbol: c.symbol, timeframe: "M1", from: String(from), to: String(to) }), env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { candles: any[] };
      expect(body.candles.length).toBe(rows.length);
      body.candles.forEach((got, i) => {
        const r = rows[i];
        expect([got.timestamp, got.open, got.high, got.low, got.close, got.volume])
          .toEqual([Math.floor(r[0] / 1e6), r[1], r[2], r[3], r[4], r[5]]);
      });
      for (let i = 1; i < body.candles.length; i++) expect(body.candles[i].timestamp - body.candles[i - 1].timestamp).toBe(60);
    });
  }

  it("higher timeframes aggregate from these files without losing candles", async () => {
    const env = makeEnv();
    const token = await premiumToken(env);
    const rows = rowsFor(CASES[1].keys);
    const from = Math.floor(rows[0][0] / 1e6), to = Math.floor(rows[rows.length - 1][0] / 1e6);
    const res = await worker.fetch(req(token, { symbol: CASES[1].symbol, timeframe: "H1", from: String(from), to: String(to) }), env);
    const body = (await res.json()) as { candles: any[] };
    // fixture runs 2026-07-30 00:00 .. 2026-08-01 11:59 UTC = 24 + 24 + 12 = exactly 60 hourly candles
    expect(body.candles.length).toBe(60);
    expect(body.candles[0].timestamp).toBe(Date.UTC(2026, 6, 30) / 1000);
    expect(body.candles[59].timestamp).toBe(Date.UTC(2026, 7, 1, 11) / 1000);
  });
});
