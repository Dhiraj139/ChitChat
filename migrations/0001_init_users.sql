-- migrations/0001_init_users.sql
--
-- Phase 1 schema — persistent user registry.
--
-- Each user is keyed by phone (primary), with userId as the secondary
-- unique index used for @-handle search. ``avatar_url`` and ``status``
-- are nullable so they can be added by later phases (profile upload,
-- about-me line) without breaking the insert path.
--
-- ``last_seen_at`` doubles as a presence record: null while currently
-- online, ms-since-epoch when last disconnected.
--
-- Migrations are run via ``npx wrangler d1 migrations apply chitchat-db``
-- against either ``--local`` or ``--remote``. Adding a new migration:
-- create ``0002_<name>.sql`` next to this file; wrangler picks up the
-- numeric ordering automatically.

CREATE TABLE IF NOT EXISTS users (
  phone         TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  avatar_seed   TEXT NOT NULL,
  avatar_url    TEXT,
  status        TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  last_seen_at  INTEGER
);

-- Secondary unique index on the lowercased user_id. Enforced lowercase
-- by the application (party/server.ts normalizes before insert).
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_user_id ON users (user_id);

-- Recent-activity index for thread-list sorting by lastSeen.
CREATE INDEX IF NOT EXISTS idx_users_last_seen ON users (last_seen_at);
