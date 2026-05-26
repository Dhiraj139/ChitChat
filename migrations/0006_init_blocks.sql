-- migrations/0006_init_blocks.sql
--
-- Phase 6 schema — block list.
--
-- One row per (blocker, blocked) ordered pair. The composite PK lets
-- ``isBlocked(blocker, blocked)`` resolve via a single PK lookup. We
-- store the relationship in the direction the user expressed it — if
-- B blocks A, the row is ``(B, A)``. The server enforces by checking
-- both directions on inbound messages: an envelope from A to B is
-- dropped if EITHER ``(A, B)`` exists (A pre-emptively blocked B, so
-- A shouldn't be reaching out anyway) or ``(B, A)`` exists (B blocked
-- A — the inbound side).
--
-- Block semantics are silent: the blocked party isn't told. Their
-- envelope is dropped without an error response (the server returns
-- success-shaped silence so a malicious client can't probe block
-- status by trial).

CREATE TABLE IF NOT EXISTS blocks (
  blocker     TEXT NOT NULL,
  blocked     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (blocker, blocked)
);

CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks (blocked);
