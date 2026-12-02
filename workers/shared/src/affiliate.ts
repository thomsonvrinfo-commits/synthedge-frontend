import type { Env } from './types';
import { d1All, d1First, d1Run, nowIso, ulid } from './db';

const REFERRAL_CODE_PATTERN = /^[a-zA-Z0-9_-]{3,64}$/;

type AffiliateEventType = 'signup' | 'payment';
interface AffiliateEventRow {
  id: string;
  event_type: AffiliateEventType;
  user_id: string;
  ref_code: string | null;
  payment_ref: string | null;
  amount: number | null;
  plan: string | null;
  status: 'pending' | 'delivered';
  attempts: number;
  next_attempt_at: string;
  created_date: string;
}

/** Reads only a syntactically valid first-touch referral cookie. */
export function getAffiliateReferralCode(request: Request): string | null {
  const cookieHeader = request.headers.get('Cookie') || '';
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== 'se_referral') continue;
    try {
      const value = decodeURIComponent(part.slice(separator + 1).trim()).trim().toLowerCase();
      return REFERRAL_CODE_PATTERN.test(value) ? value : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Inserts one immutable signup attribution event per SynthEdge user. */
export async function queueAffiliateSignup(env: Env, userId: string, refCode: string): Promise<string | null> {
  const code = String(refCode || '').trim().toLowerCase();
  if (!userId || !REFERRAL_CODE_PATTERN.test(code)) return null;

  const id = ulid();
  const now = nowIso();
  await d1Run(
    env.DB,
    `INSERT OR IGNORE INTO affiliate_events
      (id, event_type, user_id, ref_code, payment_ref, amount, plan, status, attempts, next_attempt_at, created_date, updated_date)
     VALUES (?, 'signup', ?, ?, NULL, NULL, NULL, 'pending', 0, ?, ?, ?)`,
    id, userId, code, now, now, now
  );
  const saved = await d1First<{ id: string }>(
    env.DB,
    `SELECT id FROM affiliate_events WHERE event_type = 'signup' AND user_id = ?`,
    userId
  );
  return saved?.id ?? null;
}

/** Inserts one commission event per verified Paynow transaction reference. */
export async function queueAffiliatePayment(
  env: Env,
  userId: string,
  paymentRef: string,
  amount: number,
  plan: string
): Promise<string | null> {
  const reference = String(paymentRef || '').trim();
  if (!userId || !reference || !Number.isFinite(amount) || amount <= 0) return null;

  const id = ulid();
  const now = nowIso();
  await d1Run(
    env.DB,
    `INSERT OR IGNORE INTO affiliate_events
      (id, event_type, user_id, ref_code, payment_ref, amount, plan, status, attempts, next_attempt_at, created_date, updated_date)
     VALUES (?, 'payment', ?, NULL, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    id, userId, reference, amount, String(plan || '').slice(0, 32) || null, now, now, now
  );
  const saved = await d1First<{ id: string }>(
    env.DB,
    `SELECT id FROM affiliate_events WHERE event_type = 'payment' AND payment_ref = ?`,
    reference
  );
  return saved?.id ?? null;
}

/** Attempts one outbox delivery. Remote duplicates are safe because the affiliate API is idempotent. */
export async function deliverAffiliateEvent(env: Env, eventId: string): Promise<boolean> {
  if (!env.AFFILIATE_API_URL?.trim() || !env.AFFILIATE_API_KEY?.trim()) return false;

  const event = await d1First<AffiliateEventRow>(
    env.DB,
    `SELECT id, event_type, user_id, ref_code, payment_ref, amount, plan, status, attempts, next_attempt_at, created_date
     FROM affiliate_events WHERE id = ?`,
    eventId
  );
  if (!event || event.status === 'delivered') return false;

  const endpoint = new URL(
    event.event_type === 'signup' ? '/api/signup' : '/api/payment',
    `${env.AFFILIATE_API_URL.replace(/\/+$/, '')}/`
  );
  const payload = event.event_type === 'signup'
    ? { user_id: event.user_id, ref: event.ref_code }
    : { user_id: event.user_id, payment_ref: event.payment_ref, amount: event.amount, plan: event.plan };

  try {
    const response = await fetch(endpoint.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.AFFILIATE_API_KEY,
      },
      body: JSON.stringify(payload),
    });
    const result = await response.json().catch(() => null) as { ok?: boolean } | null;
    if (!response.ok || result?.ok !== true) {
      throw new Error(`affiliate_api_http_${response.status}`);
    }

    await d1Run(
      env.DB,
      `UPDATE affiliate_events SET status = 'delivered', attempts = attempts + 1,
       last_error = NULL, updated_date = ? WHERE id = ? AND status = 'pending'`,
      nowIso(), event.id
    );
    return true;
  } catch (error) {
    const attempts = Math.max(0, Number(event.attempts) || 0);
    const delaySeconds = Math.min(6 * 60 * 60, 60 * (2 ** Math.min(attempts, 8)));
    const nextAttempt = new Date(Date.now() + delaySeconds * 1000).toISOString();
    const message = String(error instanceof Error ? error.message : error).slice(0, 300);
    try {
      await d1Run(
        env.DB,
        `UPDATE affiliate_events SET attempts = attempts + 1, next_attempt_at = ?,
         last_error = ?, updated_date = ? WHERE id = ? AND status = 'pending'`,
        nextAttempt, message, nowIso(), event.id
      );
    } catch (queueError) {
      console.error('[affiliate] could not record delivery retry', queueError);
    }
    console.warn('[affiliate] event delivery deferred', event.id, message);
    return false;
  }
}

/** Called by the Paynow Worker cron to retry pending signup and payment events. */
export async function drainAffiliateEvents(env: Env): Promise<number> {
  const pending = await d1All<AffiliateEventRow>(
    env.DB,
    `SELECT id, event_type, user_id, ref_code, payment_ref, amount, plan, status, attempts, next_attempt_at, created_date
     FROM affiliate_events
     WHERE status = 'pending' AND next_attempt_at <= ?
     ORDER BY created_date ASC LIMIT 50`,
    nowIso()
  );
  let delivered = 0;
  for (const event of pending) {
    if (await deliverAffiliateEvent(env, event.id)) delivered += 1;
  }
  return delivered;
}
