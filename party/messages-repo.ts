/**
 * D1 message-store repo. Pure data-access — no envelope routing.
 *
 * Mirrors the structure of ``users-repo.ts``: a thin layer over the
 * minimal D1 surface, safe to call with ``db === null`` (returns
 * empty results / no-ops) so callers can use the same code path
 * whether D1 is bound or not.
 *
 * Wire-shape parity: the row → ``Message`` mapper produces values that
 * match ``src/types.ts`` ``Message`` exactly (minus client-only fields
 * like ``status``). That lets the realtime layer feed inbox + history
 * directly into the existing ``appendMessageState`` reducer.
 *
 * Schema: ``migrations/0002_init_messages.sql``.
 */

import type { D1Like } from "./users-repo.js";

/** Wire-shape used by the server when serializing messages back to
 *  clients. Keep in sync with ``src/types.ts`` Message. */
export interface RepoMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  createdAt: number;
  editedAt?: number;
  deletedAt?: number;
  deliveredAt?: number;
  readAt?: number;
  replyTo?: unknown;
  forwardedFrom?: unknown;
  reactions?: Record<string, string[]>;
  attachments?: unknown[];
}

/** D1 row shape — column names, snake_case. */
interface MessageRow {
  id: string;
  from_phone: string;
  to_phone: string;
  text: string;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
  delivered_at: number | null;
  read_at: number | null;
  reply_to_json: string | null;
  forwarded_from_json: string | null;
  reactions_json: string;
  attachments_json: string;
}

function rowToMessage(row: MessageRow): RepoMessage {
  // Defensive JSON parsing — a corrupted row shouldn't break the
  // whole list. ``unknown`` cast keeps the wire shape opaque to the
  // server; the client is the type-safe consumer.
  const safeJson = <T,>(s: string | null | undefined, fallback: T): T => {
    if (!s) return fallback;
    try {
      return JSON.parse(s) as T;
    } catch {
      return fallback;
    }
  };
  const msg: RepoMessage = {
    id: row.id,
    from: row.from_phone,
    to: row.to_phone,
    text: row.text,
    createdAt: row.created_at,
  };
  if (row.edited_at !== null) msg.editedAt = row.edited_at;
  if (row.deleted_at !== null) msg.deletedAt = row.deleted_at;
  if (row.delivered_at !== null) msg.deliveredAt = row.delivered_at;
  if (row.read_at !== null) msg.readAt = row.read_at;
  const reply = safeJson<unknown | null>(row.reply_to_json, null);
  if (reply) msg.replyTo = reply;
  const forwarded = safeJson<unknown | null>(row.forwarded_from_json, null);
  if (forwarded) msg.forwardedFrom = forwarded;
  const reactions = safeJson<Record<string, string[]>>(row.reactions_json, {});
  if (Object.keys(reactions).length > 0) msg.reactions = reactions;
  const attachments = safeJson<unknown[]>(row.attachments_json, []);
  if (attachments.length > 0) msg.attachments = attachments;
  return msg;
}

/* ──────────────────────────────────────────────────────────────────
 * Write path
 * ────────────────────────────────────────────────────────────────── */

/** Insert a new message. Idempotent on the message id — a duplicate
 *  insert is a no-op rather than an error, which makes the
 *  "envelope arrives twice (BroadcastChannel + PartyKit)" case
 *  graceful on the server side. */
export async function insertMessage(
  db: D1Like | null,
  msg: RepoMessage,
): Promise<{ ok: boolean }> {
  if (!db) return { ok: false };
  await db
    .prepare(
      `INSERT OR IGNORE INTO messages (
         id, from_phone, to_phone, text, created_at,
         reply_to_json, forwarded_from_json, attachments_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      msg.id,
      msg.from,
      msg.to,
      msg.text,
      msg.createdAt,
      msg.replyTo ? JSON.stringify(msg.replyTo) : null,
      msg.forwardedFrom ? JSON.stringify(msg.forwardedFrom) : null,
      msg.attachments ? JSON.stringify(msg.attachments) : "[]",
    )
    .run();
  return { ok: true };
}

/** Apply an edit. Refuses to overwrite a deleted message OR a message
 *  the caller didn't send (``from`` check). */
export async function applyEdit(
  db: D1Like | null,
  args: { messageId: string; from: string; text: string; editedAt: number },
): Promise<{ ok: boolean }> {
  if (!db) return { ok: false };
  await db
    .prepare(
      `UPDATE messages
       SET text = ?, edited_at = ?
       WHERE id = ? AND from_phone = ? AND deleted_at IS NULL`,
    )
    .bind(args.text, args.editedAt, args.messageId, args.from)
    .run();
  return { ok: true };
}

/** Apply a delete (tombstone). Same author guard as edit. Clears
 *  text + reactions + attachments to match the client-side state. */
export async function applyDelete(
  db: D1Like | null,
  args: { messageId: string; from: string; deletedAt: number },
): Promise<{ ok: boolean }> {
  if (!db) return { ok: false };
  await db
    .prepare(
      `UPDATE messages
       SET deleted_at = ?, text = '', reactions_json = '{}', attachments_json = '[]'
       WHERE id = ? AND from_phone = ?`,
    )
    .bind(args.deletedAt, args.messageId, args.from)
    .run();
  return { ok: true };
}

/** Stamp ``delivered_at`` (or ``read_at``) on every message from
 *  ``from`` to ``to`` with ``created_at <= upToCreatedAt`` that
 *  doesn't already have it. Batch UPDATE. */
export async function applyReceipt(
  db: D1Like | null,
  args: {
    from: string;
    to: string;
    op: "delivered" | "read";
    upToCreatedAt: number;
    ackAt: number;
  },
): Promise<{ ok: boolean }> {
  if (!db) return { ok: false };
  // The CHAT pair is (someone, me). Receipt envelope's ``from`` is
  // the acknowledger (me); ``to`` is the original sender. So the
  // messages we're stamping are ``from_phone = args.to`` (the
  // original sender) and ``to_phone = args.from`` (us).
  if (args.op === "delivered") {
    await db
      .prepare(
        `UPDATE messages
         SET delivered_at = ?
         WHERE from_phone = ? AND to_phone = ?
           AND created_at <= ? AND delivered_at IS NULL`,
      )
      .bind(args.ackAt, args.to, args.from, args.upToCreatedAt)
      .run();
  } else {
    // ``read`` implies ``delivered`` — set both if delivered_at is null.
    await db
      .prepare(
        `UPDATE messages
         SET read_at = COALESCE(read_at, ?),
             delivered_at = COALESCE(delivered_at, ?)
         WHERE from_phone = ? AND to_phone = ?
           AND created_at <= ? AND read_at IS NULL`,
      )
      .bind(args.ackAt, args.ackAt, args.to, args.from, args.upToCreatedAt)
      .run();
  }
  return { ok: true };
}

/** Apply a reaction add/remove. Reactions live as a JSON blob inside
 *  the row — read-modify-write on the reactions_json column. Race-
 *  free because the message rows are owned by one Durable Object
 *  instance per room, and Workers run handlers serially per DO. */
export async function applyReaction(
  db: D1Like | null,
  args: {
    messageId: string;
    reactor: string;
    emoji: string;
    op: "add" | "remove";
  },
): Promise<{ ok: boolean }> {
  if (!db) return { ok: false };
  const current = await db
    .prepare("SELECT reactions_json FROM messages WHERE id = ?")
    .bind(args.messageId)
    .first<{ reactions_json: string }>();
  if (!current) return { ok: false };
  let reactions: Record<string, string[]> = {};
  try {
    reactions = JSON.parse(current.reactions_json) as Record<string, string[]>;
  } catch {
    reactions = {};
  }
  const list = reactions[args.emoji] ?? [];
  let next: string[];
  if (args.op === "add") {
    if (list.includes(args.reactor)) return { ok: true };
    next = [...list, args.reactor];
  } else {
    if (!list.includes(args.reactor)) return { ok: true };
    next = list.filter((r) => r !== args.reactor);
  }
  if (next.length === 0) delete reactions[args.emoji];
  else reactions[args.emoji] = next;
  await db
    .prepare("UPDATE messages SET reactions_json = ? WHERE id = ?")
    .bind(JSON.stringify(reactions), args.messageId)
    .run();
  return { ok: true };
}

/* ──────────────────────────────────────────────────────────────────
 * Read path
 * ────────────────────────────────────────────────────────────────── */

/** All messages where the given phone is sender OR recipient, newest
 *  first, capped. Used by the client's HTTP backfill on init — the
 *  client groups by peer client-side. */
export async function listRecentMessagesForUser(
  db: D1Like | null,
  phone: string,
  limit = 500,
): Promise<RepoMessage[]> {
  if (!db) return [];
  const result = await db
    .prepare(
      `SELECT * FROM messages
       WHERE from_phone = ? OR to_phone = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .bind(phone, phone, limit)
    .all<MessageRow>();
  return ((result?.results ?? []) as MessageRow[]).map(rowToMessage);
}

/** Messages between two phones, older than ``before`` (or all if not
 *  given). Used for older-history pagination per thread. */
export async function listMessagesBetween(
  db: D1Like | null,
  a: string,
  b: string,
  before?: number,
  limit = 50,
): Promise<RepoMessage[]> {
  if (!db) return [];
  const beforeTs = before ?? Number.MAX_SAFE_INTEGER;
  const result = await db
    .prepare(
      `SELECT * FROM messages
       WHERE ((from_phone = ? AND to_phone = ?) OR (from_phone = ? AND to_phone = ?))
         AND created_at < ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .bind(a, b, b, a, beforeTs, limit)
    .all<MessageRow>();
  return ((result?.results ?? []) as MessageRow[]).map(rowToMessage);
}

/** Replacement for the DO-storage inbox queue. Messages addressed to
 *  ``phone`` where ``delivered_at IS NULL`` — i.e. the peer hasn't
 *  acked them yet. Drained on connect; the connect handler re-sends
 *  them to the freshly-online client. */
export async function listUndeliveredFor(
  db: D1Like | null,
  phone: string,
  limit = 200,
): Promise<RepoMessage[]> {
  if (!db) return [];
  const result = await db
    .prepare(
      `SELECT * FROM messages
       WHERE to_phone = ? AND delivered_at IS NULL AND deleted_at IS NULL
       ORDER BY created_at ASC
       LIMIT ?`,
    )
    .bind(phone, limit)
    .all<MessageRow>();
  return ((result?.results ?? []) as MessageRow[]).map(rowToMessage);
}

