-- migrations/0007_add_user_status.sql
--
-- Phase 6 — user status (about-me / "what I'm up to").
--
-- One short string per user (cap enforced at the repo layer, 80 chars
-- to fit a chat-header subtitle). Lazy-read: ``status`` rides on the
-- existing ``SenderProfile`` payload that's already attached to every
-- register / message envelope, so peers see updated status the next
-- time the user appears in a search or sends a message. We don't
-- broadcast a dedicated "statusChanged" envelope — too chatty for the
-- benefit.

-- ``status`` column is already declared in 0001_init_users.sql; only the
-- timestamp needs to be added here.
ALTER TABLE users ADD COLUMN status_updated_at INTEGER;
