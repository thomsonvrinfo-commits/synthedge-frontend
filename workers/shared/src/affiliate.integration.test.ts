import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import type { Env } from './types';
import { d1All, d1First } from './db';
import { createFakeD1 } from './test-utils/fakeD1';
import {
  deliverAffiliateEvent,
  drainAffiliateEvents,
  getAffiliateReferralCode,
  queueAffiliatePayment,
  queueAffiliateSignup,
} from './affiliate';

const SCHEMA_PATH = path.resolve(__dirname, '../../../db/migrations');

interface TestAffiliateEvent {
  id: string;
  event_type: 'signup' | 'payment';
  user_id: string;
  ref_code: string | null;
  payment_ref: string | null;
  amount: number | null;
  plan: string | null;
  status: 'pending' | 'delivered';
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: createFakeD1(SCHEMA_PATH),
    KV: undefined as unknown as KVNamespace,
    JWT_SECRET: 'test-secret',
    APP_BASE_URL: 'http://localhost:5173',
    AFFILIATE_API_URL: 'https://affiliate.example.test',
    AFFILIATE_API_KEY: 'test-api-key',
    ...overrides,
  } as Env;
}

async function getEvent(env: Env, id: string): Promise<TestAffiliateEvent | null> {
  return d1First<TestAffiliateEvent>(
    env.DB,
    `SELECT id, event_type, user_id, ref_code, payment_ref, amount, plan,
            status, attempts, next_attempt_at, last_error
     FROM affiliate_events WHERE id = ?`,
    id,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('affiliate referral cookie', () => {
  it('reads and normalizes a valid se_referral cookie', () => {
    const request = new Request('https://auth.synthedgeapp.co.zw/auth/verify-otp', {
      headers: { Cookie: 'theme=dark; se_referral=XAFTER46' },
    });
    expect(getAffiliateReferralCode(request)).toBe('xafter46');
  });

  it('decodes a valid cookie value and rejects missing, malformed, or invalid codes', () => {
    const encoded = new Request('https://example.test', {
      headers: { Cookie: 'se_referral=xafter%34%36' },
    });
    const missing = new Request('https://example.test');
    const invalid = new Request('https://example.test', {
      headers: { Cookie: 'se_referral=ab' },
    });
    const malformed = new Request('https://example.test', {
      headers: { Cookie: 'se_referral=%E0%A4%A' },
    });

    expect(getAffiliateReferralCode(encoded)).toBe('xafter46');
    expect(getAffiliateReferralCode(missing)).toBeNull();
    expect(getAffiliateReferralCode(invalid)).toBeNull();
    expect(getAffiliateReferralCode(malformed)).toBeNull();
  });
});

describe('affiliate outbox queueing', () => {
  let env: Env;

  beforeEach(() => {
    env = makeEnv();
  });

  it('keeps the first signup attribution for a SynthEdge user', async () => {
    const firstId = await queueAffiliateSignup(env, 'user-1', 'XAFTER46');
    const secondId = await queueAffiliateSignup(env, 'user-1', 'OTHERREF');
    const rows = await d1All<TestAffiliateEvent>(env.DB, `SELECT * FROM affiliate_events`);

    expect(firstId).toBeTruthy();
    expect(secondId).toBe(firstId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ref_code).toBe('xafter46');
    expect(rows[0]?.event_type).toBe('signup');
    expect(rows[0]?.status).toBe('pending');
  });

  it('rejects invalid signup input without writing an event', async () => {
    expect(await queueAffiliateSignup(env, '', 'xafter46')).toBeNull();
    expect(await queueAffiliateSignup(env, 'user-1', 'ab')).toBeNull();
    expect(await d1All(env.DB, `SELECT id FROM affiliate_events`)).toHaveLength(0);
  });

  it('deduplicates a payment by Paynow transaction reference', async () => {
    const firstId = await queueAffiliatePayment(env, 'user-1', 'PAYNOW-123', 9.99, 'monthly');
    const secondId = await queueAffiliatePayment(env, 'user-1', 'PAYNOW-123', 9.99, 'monthly');
    const rows = await d1All<TestAffiliateEvent>(env.DB, `SELECT * FROM affiliate_events`);

    expect(firstId).toBeTruthy();
    expect(secondId).toBe(firstId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.event_type).toBe('payment');
    expect(rows[0]?.payment_ref).toBe('PAYNOW-123');
    expect(rows[0]?.amount).toBe(9.99);
    expect(rows[0]?.plan).toBe('monthly');
  });

  it('rejects invalid payment input without writing an event', async () => {
    expect(await queueAffiliatePayment(env, 'user-1', 'PAYNOW-0', 0, 'monthly')).toBeNull();
    expect(await queueAffiliatePayment(env, 'user-1', 'PAYNOW-NAN', Number.NaN, 'monthly')).toBeNull();
    expect(await queueAffiliatePayment(env, '', 'PAYNOW-123', 9.99, 'monthly')).toBeNull();
    expect(await d1All(env.DB, `SELECT id FROM affiliate_events`)).toHaveLength(0);
  });
});

describe('affiliate outbox delivery and retries', () => {
  it('posts a queued signup with the server-side key and marks it delivered', async () => {
    const env = makeEnv();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ ok: true, attributed: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const eventId = await queueAffiliateSignup(env, 'user-2', 'xafter46');
    expect(eventId).toBeTruthy();
    expect(await deliverAffiliateEvent(env, eventId!)).toBe(true);

    const call = fetchMock.mock.calls[0];
    expect(call).toBeDefined();
    const [url, init] = call!;
    expect(String(url)).toBe('https://affiliate.example.test/api/signup');
    expect((init?.headers as Record<string, string>)['x-api-key']).toBe('test-api-key');
    expect(JSON.parse(String(init?.body))).toEqual({ user_id: 'user-2', ref: 'xafter46' });

    const saved = await getEvent(env, eventId!);
    expect(saved?.status).toBe('delivered');
    expect(saved?.attempts).toBe(1);
    expect(saved?.last_error).toBeNull();

    // Once delivered, another call is a no-op and does not make a second HTTP request.
    expect(await deliverAffiliateEvent(env, eventId!)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps events pending and schedules a retry when the affiliate API fails', async () => {
    const env = makeEnv();
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ ok: false }), { status: 503 }),
    ));

    const eventId = await queueAffiliatePayment(env, 'user-3', 'PAYNOW-503', 19.99, 'annual');
    expect(eventId).toBeTruthy();
    expect(await deliverAffiliateEvent(env, eventId!)).toBe(false);

    const saved = await getEvent(env, eventId!);
    expect(saved?.status).toBe('pending');
    expect(saved?.attempts).toBe(1);
    expect(saved?.last_error).toContain('affiliate_api_http_503');
    expect(new Date(saved!.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('does not call the affiliate API when the server-side key is missing', async () => {
    const env = makeEnv({ AFFILIATE_API_KEY: undefined });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const eventId = await queueAffiliateSignup(env, 'user-4', 'xafter46');

    expect(await deliverAffiliateEvent(env, eventId!)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await getEvent(env, eventId!))?.status).toBe('pending');
  });

  it('drains due pending signup and payment events', async () => {
    const env = makeEnv();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await queueAffiliateSignup(env, 'user-5', 'xafter46');
    await queueAffiliatePayment(env, 'user-6', 'PAYNOW-DRAIN', 9.99, 'monthly');

    expect(await drainAffiliateEvents(env)).toBe(2);
    const rows = await d1All<TestAffiliateEvent>(env.DB, `SELECT * FROM affiliate_events`);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'delivered')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

