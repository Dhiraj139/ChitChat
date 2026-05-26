/**
 * D1 user-registry repo. Pure data-access — no envelope routing here.
 *
 * Two functions, both safe to call when ``db`` is ``null`` (returns
 * undefined / null silently). That property lets the server use a
 * single code path whether D1 is bound or not — when it isn't, the
 * existing Durable Object storage fallback kicks in.
 *
 * Schema: ``migrations/0001_init_users.sql``.
 */

/** Minimal subset of the D1 surface we actually use. Letting us mock it
 *  in tests without dragging the entire ``@cloudflare/workers-types``
 *  D1 type into the test fixture. */
export interface D1Like {
  prepare(query: string): D1PreparedLike;
}

export interface D1PreparedLike {
  bind(...values: unknown[]): D1PreparedLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ success: boolean } | unknown>;
  /** Fetch all matching rows. Used by the message-store read paths. */
  all<T = Record<string, unknown>>(): Promise<{ results: T[] } | null>;
}

export interface UserRow {
  phone: string;
  userId: string;
  displayName: string;
  avatarSeed: string;
  /** Phase 6 — user-set status text (e.g. "🌴 on vacation"). Max 80
   *  chars enforced at the repo layer. ``null`` when the user has never
   *  set one. */
  status?: string | null;
  /** Last write time for the status field — useful so peers' caches
   *  can prefer newer copies if they ever receive a divergent value. */
  statusUpdatedAt?: number | null;
}

interface DbUserRow {
  phone: string;
  user_id: string;
  display_name: string;
  avatar_seed: string;
  status?: string | null;
  status_updated_at?: number | null;
}

function rowToUser(row: DbUserRow): UserRow {
  return {
    phone: row.phone,
    userId: row.user_id,
    displayName: row.display_name,
    avatarSeed: row.avatar_seed,
    status: row.status ?? null,
    statusUpdatedAt: row.status_updated_at ?? null,
  };
}

/** Phase 6 — repo-level cap on status length. The server clamps
 *  inbound writes; the client UI also caps but defense-in-depth is
 *  free. */
export const STATUS_MAX_CHARS = 80;

/** Upsert a user profile keyed by phone. ``userId`` is stored
 *  lower-cased — the secondary index is case-insensitive at the
 *  application level. Returns ``false`` if the userId is already
 *  claimed by a different phone (first-claim-wins). */
export async function upsertUser(
  db: D1Like | null,
  profile: UserRow,
): Promise<{ ok: boolean; conflict?: boolean }> {
  if (!db) return { ok: false };
  const userId = profile.userId.toLowerCase();
  const now = Date.now();

  // Step 1: check the userId index for a conflicting claim.
  const existing = await db
    .prepare("SELECT phone FROM users WHERE user_id = ? LIMIT 1")
    .bind(userId)
    .first<{ phone: string }>();
  if (existing && existing.phone !== profile.phone) {
    return { ok: false, conflict: true };
  }

  // Step 2: upsert.
  await db
    .prepare(
      `INSERT INTO users (phone, user_id, display_name, avatar_seed, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(phone) DO UPDATE SET
         user_id = excluded.user_id,
         display_name = excluded.display_name,
         avatar_seed = excluded.avatar_seed,
         updated_at = excluded.updated_at`,
    )
    .bind(profile.phone, userId, profile.displayName, profile.avatarSeed, now, now)
    .run();
  return { ok: true };
}

/** Find a user by their lower-cased userId. Returns ``null`` if not
 *  found OR if ``db`` is null (no D1 bound). */
export async function findUserByUserId(
  db: D1Like | null,
  userId: string,
): Promise<UserRow | null> {
  if (!db) return null;
  const normalized = userId.trim().toLowerCase();
  if (!normalized) return null;
  const row = await db
    .prepare(
      `SELECT phone, user_id, display_name, avatar_seed, status, status_updated_at
       FROM users WHERE user_id = ? LIMIT 1`,
    )
    .bind(normalized)
    .first<DbUserRow>();
  return row ? rowToUser(row) : null;
}

/** Find a user by their phone (the canonical identity). Used by the
 *  server when attaching a ``senderProfile`` to outbound envelopes —
 *  the sender's phone comes from the JWT, this lookup hydrates the
 *  rest of the wire shape. */
export async function findUserByPhone(
  db: D1Like | null,
  phone: string,
): Promise<UserRow | null> {
  if (!db || !phone) return null;
  const row = await db
    .prepare(
      `SELECT phone, user_id, display_name, avatar_seed, status, status_updated_at
       FROM users WHERE phone = ? LIMIT 1`,
    )
    .bind(phone)
    .first<DbUserRow>();
  return row ? rowToUser(row) : null;
}

/** Phase 6 — update a user's status text. Empty / whitespace clears it.
 *  Returns ``{ok:true, status}`` so the caller can echo the clamped
 *  value back to the client. */
export async function updateUserStatus(
  db: D1Like | null,
  phone: string,
  raw: string,
): Promise<{ ok: boolean; status: string | null }> {
  if (!db) return { ok: false, status: null };
  const trimmed = raw.trim();
  const clamped = trimmed.length > STATUS_MAX_CHARS
    ? trimmed.slice(0, STATUS_MAX_CHARS)
    : trimmed;
  const stored: string | null = clamped.length === 0 ? null : clamped;
  const now = Date.now();
  await db
    .prepare("UPDATE users SET status = ?, status_updated_at = ? WHERE phone = ?")
    .bind(stored, now, phone)
    .run();
  return { ok: true, status: stored };
}

/** Stamp ``last_seen_at`` when a user disconnects. Best-effort — we
 *  don't surface failures because presence is non-critical. */
export async function stampLastSeen(
  db: D1Like | null,
  phone: string,
): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare("UPDATE users SET last_seen_at = ? WHERE phone = ?")
      .bind(Date.now(), phone)
      .run();
  } catch {
    /* ignore */
  }
}
