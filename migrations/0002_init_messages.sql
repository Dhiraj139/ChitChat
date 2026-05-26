-- migrations/0002_init_messages.sql
--
-- Phase 2 schema — persistent message store + per-user thread metadata.
--
-- Messages table holds every message ever sent, soft-deletion via
-- ``deleted_at`` tombstone. The complex value-objects (reply_to,
-- forwarded_from, reactions, attachments) are stored as JSON strings
-- — none of them are queried as relational fields, so promoting them
-- to columns just churns the schema every time the wire-shape evolves.
--
-- Read receipts: ``delivered_at`` set when the recipient's client
-- acknowledges receipt of the envelope; ``read_at`` set when the
-- recipient opens the thread. Both are sender-side concerns; the
-- recipient already has the message in their list.
--
-- Composite indexes:
--   ``idx_msg_pair_time`` accelerates the bidirectional thread query
--   (messages between A and B sorted newest-first). Hot path.
--   ``idx_msg_to_undelivered`` accelerates the offline-inbox query
--   (give me everything addressed to phone X where delivered_at IS NULL).

CREATE TABLE IF NOT EXISTS messages (
  id                   TEXT PRIMARY KEY,
  from_phone           TEXT NOT NULL,
  to_phone             TEXT NOT NULL,
  text                 TEXT NOT NULL DEFAULT '',
  created_at           INTEGER NOT NULL,
  edited_at            INTEGER,
  deleted_at           INTEGER,
  delivered_at         INTEGER,
  read_at              INTEGER,
  reply_to_json        TEXT,
  forwarded_from_json  TEXT,
  reactions_json       TEXT NOT NULL DEFAULT '{}',
  attachments_json     TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_msg_pair_time
  ON messages (from_phone, to_phone, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_msg_to_undelivered
  ON messages (to_phone, delivered_at);

-- Per-user thread settings: mute, pin, last-opened. Owner_phone is the
-- viewing user; peer_phone is the other side of the 1:1.
CREATE TABLE IF NOT EXISTS thread_meta (
  owner_phone     TEXT NOT NULL,
  peer_phone      TEXT NOT NULL,
  muted           INTEGER NOT NULL DEFAULT 0,
  pinned_msg_id   TEXT,
  last_opened_at  INTEGER,
  PRIMARY KEY (owner_phone, peer_phone)
);
