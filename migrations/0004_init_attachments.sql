-- migrations/0004_init_attachments.sql
--
-- Phase 4 schema — attachments stored in R2, metadata in D1.
--
-- The blob bytes live in the R2 bucket under ``r2_key`` (which is the
-- SHA-256 hex of the bytes — content-addressed, so identical uploads
-- dedupe automatically). This table is the metadata index: who
-- uploaded it, what message it belongs to, how big it is, what kind
-- (image / file), original filename.
--
-- ``message_id`` is nullable so an upload can complete BEFORE the
-- user sends the message that references it. The server stamps the
-- message_id when the message envelope arrives. Periodic cleanup
-- (future phase) deletes orphaned rows older than 1h where
-- message_id IS NULL.

CREATE TABLE IF NOT EXISTS attachments (
  id            TEXT PRIMARY KEY,
  uploader      TEXT NOT NULL,
  message_id    TEXT,
  kind          TEXT NOT NULL,
  name          TEXT,
  mime          TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  r2_key        TEXT NOT NULL,
  width         INTEGER,
  height        INTEGER,
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_att_uploader ON attachments (uploader);
CREATE INDEX IF NOT EXISTS idx_att_message ON attachments (message_id);
CREATE INDEX IF NOT EXISTS idx_att_r2_key ON attachments (r2_key);
