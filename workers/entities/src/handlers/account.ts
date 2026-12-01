// POST /account/delete — permanently delete the signed-in user's account and personal data.
//
// What is removed: trades, replay sessions, trading rules, trader profile, subscription row,
// broker connections + broker trades (the MetaAPI account is revoked too), AI conversations and
// messages, refresh tokens, OTP codes and every uploaded screenshot (R2).
//
// What is kept: the `users` row, ANONYMISED (no email, name or password), plus payment_records and
// their audit log, because financial records must survive and payment_records references users(id).
// A row in `deleted_accounts` records that the deletion happened.
//
// Safety: requires a valid session AND re-authentication — the account password, or the literal word
// DELETE for Google-only accounts that have no password. Attempts are rate-limited.

import type { Env } from "@synthedge/shared";
import { jsonError, d1First, d1All, nowIso, rateLimit, verifyPassword } from "@synthedge/shared";
import { createMetaApiClient } from "../broker/metaApiClient";

interface AuthedUser {
  id: string;
  role?: string;
}

interface DeleteBody {
  password?: string;
  confirm?: string;
}

export async function deleteAccount(request: Request, env: Env, user: AuthedUser): Promise<Response> {
  const limit = await rateLimit(env.KV, `delete-account:${user.id}`, 5, 15 * 60);
  if (!limit.allowed) return jsonError("Too many attempts. Try again in a few minutes.", 429);

  const body = await request.json<DeleteBody>().catch(() => null);

  const row = await d1First<{ id: string; password_hash: string | null }>(
    env.DB,
    `SELECT id, password_hash FROM users WHERE id = ?`,
    user.id
  );
  if (!row) return jsonError("Account not found", 404);

  // Re-authenticate: a stolen/left-open session alone must not be able to wipe an account.
  if (row.password_hash) {
    const ok = body?.password ? await verifyPassword(body.password, row.password_hash) : false;
    if (!ok) return jsonError("Incorrect password", 403);
  } else if (body?.confirm !== "DELETE") {
    return jsonError('Type DELETE to confirm', 400);
  }

  // 1) Revoke MetaAPI accounts (best effort — must never block the deletion).
  if (env.METAAPI_TOKEN) {
    const conns = await d1All<{ metaapi_account_id: string | null }>(
      env.DB,
      `SELECT metaapi_account_id FROM broker_connections WHERE created_by_id = ? AND metaapi_account_id IS NOT NULL`,
      user.id
    );
    const metaApi = createMetaApiClient(env.METAAPI_TOKEN);
    for (const c of conns) {
      if (c.metaapi_account_id) await metaApi.deleteAccount(c.metaapi_account_id).catch(() => {});
    }
  }

  // 2) Delete every uploaded screenshot (keys are "{userId}/{id}.{ext}").
  if (env.BUCKET) {
    let cursor: string | undefined;
    do {
      const page = await env.BUCKET.list({ prefix: `${user.id}/`, cursor });
      const keys = page.objects.map((o) => o.key);
      if (keys.length) await env.BUCKET.delete(keys);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }

  // 3) Delete personal data + anonymise the user row, atomically (children first).
  const now = nowIso();
  const del = (table: string, col = "created_by_id") =>
    env.DB.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).bind(user.id);

  await env.DB.batch([
    del("ai_messages"),
    del("ai_conversations"),
    del("broker_trades"),
    del("broker_connections"),
    del("trades"),
    del("replay_sessions"),
    del("trading_rules"),
    del("usage_events"),
    del("trader_profiles"),
    del("user_subscriptions"),
    del("refresh_tokens", "user_id"),
    del("otp_codes", "user_id"),
    env.DB.prepare(
      `UPDATE users SET email = ?, password_hash = NULL, full_name = NULL, subscription_status = 'CANCELLED',
              paynow_reference = NULL, updated_date = ? WHERE id = ?`
    ).bind(`deleted-${user.id}@deleted.invalid`, now, user.id),
    env.DB.prepare(`INSERT OR REPLACE INTO deleted_accounts (user_id, deleted_date) VALUES (?, ?)`).bind(user.id, now),
  ]);

  return Response.json({ ok: true });
}
