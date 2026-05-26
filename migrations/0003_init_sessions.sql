-- migrations/0003_init_sessions.sql
--
-- Phase 3 schema — refresh-token sessions.
--
-- We never store raw refresh tokens; only their SHA-256 hash. That way
-- a database leak doesn't immediately compromise active sessions
-- (attacker would have to brute-force a 32-byte random source).
--
-- ``device_label`` is a free-text hint (UA fragment, "iPhone 15 — Safari",
-- etc.) so a user listing their active sessions in Phase 6 settings
-- can recognize which device a token belongs to.
--
-- ``expires_at`` enforces TTL at the application layer; a cron in a
-- future phase can prune ``WHERE expires_at < now() OR revoked_at IS
-- NOT NULL`` to keep the table bounded.

CREATE TABLE IF NOT EXISTS sessions (
  refresh_hash    TEXT PRIMARY KEY,
  phone           TEXT NOT NULL,
  device_label    TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  last_used_at    INTEGER,
  revoked_at      INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sessions_phone ON sessions (phone);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
