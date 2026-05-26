-- migrations/0005_init_push_subscriptions.sql
--
-- Phase 5 schema — Web Push subscriptions.
--
-- One row per (browser, profile, origin) tuple — the ``endpoint`` URL
-- is unique per-subscription per-origin per-browser, so we make it the
-- primary key. Browsers may invalidate a subscription at any time
-- (user revokes permission, browser is uninstalled, push service prunes
-- inactive endpoints). When that happens the push service returns 404
-- or 410 to a delivery attempt; ``deletePushSubscription`` in
-- ``push-repo.ts`` cleans up.
--
-- ``p256dh`` and ``auth`` are the client-side encryption keys the
-- browser generated when the user subscribed. For Phase 5 we send
-- payload-less pushes (the service worker fires a generic "new message"
-- notification) so we don't actually use these keys yet — but storing
-- them keeps the upgrade-to-encrypted-payloads path open without a
-- second migration.
--
-- The ``phone`` index supports "fan out to every device this user
-- registered" — the server hits this index in ``onMessage`` when the
-- recipient has no live WebSocket.

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint    TEXT PRIMARY KEY,
  phone       TEXT NOT NULL,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  ua          TEXT,
  created_at  INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_push_phone ON push_subscriptions (phone);
