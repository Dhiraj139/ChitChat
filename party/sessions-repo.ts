/**
 * D1 sessions-repo — refresh token storage for Phase 3 auth.
 *
 * We store the SHA-256 hash of each refresh token, never the raw bytes.
 * That way a DB dump doesn't immediately compromise live sessions —
 * an attacker would need to brute-force a 32-byte random source.
 *
 * Schema: ``migrations/0003_init_sessions.sql``.
 */

import type { D1Like } from "./users-repo.js";

export interface SessionRow {
  refreshHash: string;
  phone: string;
  deviceLabel: string | null;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

interface DbSessionRow {
  refresh_hash: string;
  phone: string;
  device_label: string | null;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

function rowToSession(r: DbSessionRow): SessionRow {
  return {
    refreshHash: r.refresh_hash,
    phone: r.phone,
    deviceLabel: r.device_label,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
  };
}

/** Refresh tokens live for 30 days. Each successful refresh extends
 *  ``last_used_at`` but does NOT extend ``expires_at`` — to extend the
 *  device's stay you have to sign in fresh. (Standard tradeoff between
 *  UX convenience and revocation guarantees.) */
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Create a new session row. Caller has already generated the raw
 *  refresh token + computed its hash. */
export async function createSession(
  db: D1Like | null,
  args: {
    refreshHash: string;
    phone: string;
    deviceLabel?: string;
  },
): Promise<{ ok: boolean; expiresAt: number }> {
  if (!db) return { ok: false, expiresAt: 0 };
  const now = Date.now();
  const expiresAt = now + REFRESH_TTL_MS;
  await db
    .prepare(
      `INSERT INTO sessions (refresh_hash, phone, device_label, created_at, expires_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(args.refreshHash, args.phone, args.deviceLabel ?? null, now, expiresAt, now)
    .run();
  return { ok: true, expiresAt };
}

/** Look up a session by refresh-token hash. Returns the row if it
 *  exists AND is unexpired AND not revoked. Null otherwise. */
export async function findActiveSession(
  db: D1Like | null,
  refreshHash: string,
): Promise<SessionRow | null> {
  if (!db) return null;
  const row = await db
    .prepare(
      `SELECT refresh_hash, phone, device_label, created_at, expires_at, last_used_at, revoked_at
       FROM sessions WHERE refresh_hash = ? LIMIT 1`,
    )
    .bind(refreshHash)
    .first<DbSessionRow>();
  if (!row) return null;
  const sess = rowToSession(row);
  if (sess.revokedAt) return null;
  if (sess.expiresAt < Date.now()) return null;
  return sess;
}

/** Bump ``last_used_at`` on a successful refresh. Best-effort. */
export async function touchSession(
  db: D1Like | null,
  refreshHash: string,
): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare("UPDATE sessions SET last_used_at = ? WHERE refresh_hash = ?")
      .bind(Date.now(), refreshHash)
      .run();
  } catch {
    /* ignore */
  }
}

/** Revoke a single session (logout). Returns ``true`` if a row was
 *  affected; ``false`` if the hash didn't match (no leak — we just
 *  exit silently in that branch). */
export async function revokeSession(
  db: D1Like | null,
  refreshHash: string,
): Promise<boolean> {
  if (!db) return false;
  const row = await db
    .prepare("SELECT refresh_hash FROM sessions WHERE refresh_hash = ? LIMIT 1")
    .bind(refreshHash)
    .first<{ refresh_hash: string }>();
  if (!row) return false;
  await db
    .prepare("UPDATE sessions SET revoked_at = ? WHERE refresh_hash = ?")
    .bind(Date.now(), refreshHash)
    .run();
  return true;
}

/** Phase 6 — list every ACTIVE session for a phone (unrevoked +
 *  unexpired). The refresh_hash IS the natural id we expose to the
 *  client: knowing the hash grants nothing because it's a one-way
 *  digest of the actual token, and the client can use it as the
 *  identifier when revoking a specific row. */
export async function listSessionsForPhone(
  db: D1Like | null,
  phone: string,
): Promise<SessionRow[]> {
  if (!db || !phone) return [];
  const now = Date.now();
  const r = await db
    .prepare(
      `SELECT refresh_hash, phone, device_label, created_at, expires_at, last_used_at, revoked_at
       FROM sessions
       WHERE phone = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY COALESCE(last_used_at, created_at) DESC`,
    )
    .bind(phone, now)
    .all<DbSessionRow>();
  return (r?.results ?? []).map(rowToSession);
}

/** Revoke a session by its refresh_hash, but ONLY if the row belongs to
 *  the calling phone. Returns ``true`` on a successful revoke, ``false``
 *  if the hash didn't match the phone (the caller turns that into a
 *  404 — a phone can't enumerate sessions of other phones). */
export async function revokeSessionByHashForPhone(
  db: D1Like | null,
  phone: string,
  refreshHash: string,
): Promise<boolean> {
  if (!db) return false;
  const row = await db
    .prepare(
      "SELECT phone FROM sessions WHERE refresh_hash = ? LIMIT 1",
    )
    .bind(refreshHash)
    .first<{ phone: string }>();
  if (!row || row.phone !== phone) return false;
  await db
    .prepare("UPDATE sessions SET revoked_at = ? WHERE refresh_hash = ?")
    .bind(Date.now(), refreshHash)
    .run();
  return true;
}
