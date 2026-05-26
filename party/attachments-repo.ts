/**
 * D1 attachments-repo — Phase 4 message-media metadata.
 *
 * The bytes themselves live in R2 (bound as ``MEDIA``). This repo
 * owns the SQL: who uploaded it, what message it ended up in, what
 * size + dimensions, original filename.
 *
 * The ``r2_key`` is the SHA-256 hex of the bytes — content-addressed
 * storage. Identical uploads dedupe in R2 (we still create a fresh
 * attachment row, but only one set of bytes occupies storage).
 *
 * Schema: ``migrations/0004_init_attachments.sql``.
 */

import type { D1Like } from "./users-repo.js";

export interface AttachmentRow {
  id: string;
  uploader: string;
  messageId: string | null;
  kind: "image" | "file";
  name: string | null;
  mime: string;
  sizeBytes: number;
  r2Key: string;
  width: number | null;
  height: number | null;
  createdAt: number;
}

interface DbAttachmentRow {
  id: string;
  uploader: string;
  message_id: string | null;
  kind: string;
  name: string | null;
  mime: string;
  size_bytes: number;
  r2_key: string;
  width: number | null;
  height: number | null;
  created_at: number;
}

function rowToAttachment(row: DbAttachmentRow): AttachmentRow {
  return {
    id: row.id,
    uploader: row.uploader,
    messageId: row.message_id,
    kind: row.kind === "image" ? "image" : "file",
    name: row.name,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    r2Key: row.r2_key,
    width: row.width,
    height: row.height,
    createdAt: row.created_at,
  };
}

export interface InsertAttachmentArgs {
  id: string;
  uploader: string;
  kind: "image" | "file";
  name?: string | null;
  mime: string;
  sizeBytes: number;
  r2Key: string;
  width?: number | null;
  height?: number | null;
}

/** Insert a fresh attachment row. ``message_id`` starts null; the
 *  server stamps it via ``attachAttachmentToMessage`` when the
 *  message envelope arrives. */
export async function insertAttachment(
  db: D1Like | null,
  args: InsertAttachmentArgs,
): Promise<{ ok: boolean }> {
  if (!db) return { ok: false };
  await db
    .prepare(
      `INSERT INTO attachments (
         id, uploader, kind, name, mime, size_bytes, r2_key, width, height, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      args.id,
      args.uploader,
      args.kind,
      args.name ?? null,
      args.mime,
      args.sizeBytes,
      args.r2Key,
      args.width ?? null,
      args.height ?? null,
      Date.now(),
    )
    .run();
  return { ok: true };
}

/** Look up an attachment by id. Used by the proxy-download route to
 *  resolve which R2 object to stream. */
export async function findAttachment(
  db: D1Like | null,
  id: string,
): Promise<AttachmentRow | null> {
  if (!db) return null;
  const row = await db
    .prepare(
      `SELECT id, uploader, message_id, kind, name, mime, size_bytes, r2_key, width, height, created_at
       FROM attachments WHERE id = ? LIMIT 1`,
    )
    .bind(id)
    .first<DbAttachmentRow>();
  return row ? rowToAttachment(row) : null;
}

/** Link an attachment to a message — server calls this after
 *  persisting a message envelope that references attachment ids.
 *  Idempotent: setting the same message id twice is a no-op. */
export async function attachAttachmentToMessage(
  db: D1Like | null,
  attachmentId: string,
  messageId: string,
): Promise<{ ok: boolean }> {
  if (!db) return { ok: false };
  await db
    .prepare(
      `UPDATE attachments SET message_id = ? WHERE id = ? AND (message_id IS NULL OR message_id = ?)`,
    )
    .bind(messageId, attachmentId, messageId)
    .run();
  return { ok: true };
}

/** Garbage collection — delete orphaned (no message_id) attachment
 *  rows older than ``maxAgeMs``. Returns the count. The R2 blob
 *  cleanup is a separate concern (object lifecycle rule on the
 *  bucket, or an explicit ``MEDIA.delete()`` in the caller). */
export async function deleteOrphanedAttachments(
  db: D1Like | null,
  maxAgeMs: number = 60 * 60 * 1000,
): Promise<{ rowsDeleted: number; r2KeysFreed: string[] }> {
  if (!db) return { rowsDeleted: 0, r2KeysFreed: [] };
  const cutoff = Date.now() - maxAgeMs;
  // Look up the keys we'll free so the caller can clean R2 too.
  const stale = await db
    .prepare(
      `SELECT r2_key FROM attachments WHERE message_id IS NULL AND created_at < ?`,
    )
    .bind(cutoff)
    .all<{ r2_key: string }>();
  const keys = (stale?.results ?? []).map((r) => r.r2_key);
  await db
    .prepare(`DELETE FROM attachments WHERE message_id IS NULL AND created_at < ?`)
    .bind(cutoff)
    .run();
  return { rowsDeleted: keys.length, r2KeysFreed: keys };
}
