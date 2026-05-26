/**
 * D1 blocks-repo — Phase 6 block list.
 *
 * One row per ordered ``(blocker, blocked)`` pair. The composite PK
 * supports an O(1) "does blocker have blocked on their list?" query.
 * The server enforces block semantics on inbound ``message`` envelopes
 * — the routing path consults ``isBlockedEither`` to decide whether to
 * drop. See ``party/server.ts`` for the cache wrapping this repo.
 *
 * Schema: ``migrations/0006_init_blocks.sql``.
 */

import type { D1Like } from "./users-repo.js";

/** Add a block. Idempotent — ON CONFLICT keeps the original created_at
 *  so the UI can show "blocked since …" without a separate read. */
export async function addBlock(
  db: D1Like | null,
  blocker: string,
  blocked: string,
): Promise<{ ok: boolean }> {
  if (!db || !blocker || !blocked) return { ok: false };
  if (blocker === blocked) return { ok: false };
  await db
    .prepare(
      `INSERT INTO blocks (blocker, blocked, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(blocker, blocked) DO NOTHING`,
    )
    .bind(blocker, blocked, Date.now())
    .run();
  return { ok: true };
}

/** Remove a block. Idempotent — removing a non-existent block is a
 *  no-op (no error). */
export async function removeBlock(
  db: D1Like | null,
  blocker: string,
  blocked: string,
): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare("DELETE FROM blocks WHERE blocker = ? AND blocked = ?")
      .bind(blocker, blocked)
      .run();
  } catch {
    /* ignore */
  }
}

/** All phones that ``blocker`` has blocked. Used by the Settings UI
 *  to render the blocked-users list. */
export async function listBlockedBy(
  db: D1Like | null,
  blocker: string,
): Promise<{ blocked: string; createdAt: number }[]> {
  if (!db) return [];
  const r = await db
    .prepare(
      "SELECT blocked, created_at FROM blocks WHERE blocker = ? ORDER BY created_at DESC",
    )
    .bind(blocker)
    .all<{ blocked: string; created_at: number }>();
  return (r?.results ?? []).map((row) => ({
    blocked: row.blocked,
    createdAt: row.created_at,
  }));
}

/** Is EITHER direction of the pair blocked? Drops the envelope if so.
 *
 *  - ``isBlockedEither(A, B) === true`` means: A blocked B, or B blocked A.
 *    The server uses this when routing a message from A to B; in both
 *    cases the message should be dropped silently. */
export async function isBlockedEither(
  db: D1Like | null,
  a: string,
  b: string,
): Promise<boolean> {
  if (!db || !a || !b || a === b) return false;
  // One indexed lookup per direction. We could OR these into a single
  // query, but two PK hits are still fast and the resulting code is
  // easier to reason about + cache.
  const row = await db
    .prepare(
      `SELECT 1 AS hit FROM blocks
       WHERE (blocker = ? AND blocked = ?)
          OR (blocker = ? AND blocked = ?)
       LIMIT 1`,
    )
    .bind(a, b, b, a)
    .first<{ hit: number }>();
  return !!row;
}
