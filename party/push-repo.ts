/**
 * D1 push-repo — Web Push subscriptions.
 *
 * Each row is one (browser, profile) pair — the ``endpoint`` URL is
 * unique per subscription and is the natural PK. ``phone`` is the
 * lookup key for the "fan out to every device this user owns" path
 * the server hits in ``onMessage``.
 *
 * Schema: ``migrations/0005_init_push_subscriptions.sql``.
 */

import type { D1Like } from "./users-repo.js";

export interface PushSubscriptionRow {
  endpoint: string;
  phone: string;
  p256dh: string;
  auth: string;
  ua: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

interface DbPushRow {
  endpoint: string;
  phone: string;
  p256dh: string;
  auth: string;
  ua: string | null;
  created_at: number;
  last_used_at: number | null;
}

function rowToSubscription(r: DbPushRow): PushSubscriptionRow {
  return {
    endpoint: r.endpoint,
    phone: r.phone,
    p256dh: r.p256dh,
    auth: r.auth,
    ua: r.ua,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  };
}

/** Insert-or-update a subscription. The same browser hitting subscribe
 *  twice (e.g. after permission re-grant) re-uses the existing row so
 *  the table stays one-row-per-device. */
export async function upsertPushSubscription(
  db: D1Like | null,
  args: {
    endpoint: string;
    phone: string;
    p256dh: string;
    auth: string;
    ua?: string;
  },
): Promise<{ ok: boolean }> {
  if (!db) return { ok: false };
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO push_subscriptions
         (endpoint, phone, p256dh, auth, ua, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         phone = excluded.phone,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         ua = excluded.ua,
         last_used_at = excluded.last_used_at`,
    )
    .bind(args.endpoint, args.phone, args.p256dh, args.auth, args.ua ?? null, now, now)
    .run();
  return { ok: true };
}

/** Delete a single subscription. Called by the client on sign-out + by
 *  ``sendPush`` when the push service returns 404 / 410. */
export async function deletePushSubscription(
  db: D1Like | null,
  endpoint: string,
): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare("DELETE FROM push_subscriptions WHERE endpoint = ?")
      .bind(endpoint)
      .run();
  } catch {
    /* swallow — best-effort cleanup */
  }
}

/** All active subscriptions for one phone (one row per device). The
 *  server fans out a push to each row when this phone has no live
 *  WebSocket connection. */
export async function listSubscriptionsForPhone(
  db: D1Like | null,
  phone: string,
): Promise<PushSubscriptionRow[]> {
  if (!db) return [];
  const result = await db
    .prepare(
      `SELECT endpoint, phone, p256dh, auth, ua, created_at, last_used_at
       FROM push_subscriptions WHERE phone = ?`,
    )
    .bind(phone)
    .all<DbPushRow>();
  return (result?.results ?? []).map(rowToSubscription);
}

/** Bump ``last_used_at`` after a successful push delivery. Used so an
 *  operator can spot stale subscriptions to prune. Best-effort. */
export async function touchPushSubscription(
  db: D1Like | null,
  endpoint: string,
): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare("UPDATE push_subscriptions SET last_used_at = ? WHERE endpoint = ?")
      .bind(Date.now(), endpoint)
      .run();
  } catch {
    /* ignore */
  }
}
