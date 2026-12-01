-- Part 7: per-tenant rate limits and digest windows.

-- Rate limit overrides. NULL = use RATE_LIMIT_RPS / RATE_LIMIT_BURST.
ALTER TABLE tenants ADD COLUMN rate_limit_per_sec INT CHECK (rate_limit_per_sec > 0);
ALTER TABLE tenants ADD COLUMN rate_limit_burst INT CHECK (rate_limit_burst > 0);

-- Digest: repeated notifications for the same (user, category) inside a
-- window are combined. The first one (the "leader") is sent when the window
-- closes; the rest are stored with status 'digested' and point at it.
ALTER TABLE notifications ADD COLUMN digest_window_sec INT CHECK (digest_window_sec > 0);
ALTER TABLE notifications ADD COLUMN digest_parent_id UUID;
-- Filled in by the router on the leader: { count, items }.
ALTER TABLE notifications ADD COLUMN digest JSONB;

ALTER TABLE notifications DROP CONSTRAINT notifications_status_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_status_check
  CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled', 'digested'));

-- INDEX (partial): "which notifications were folded into this leader?"
-- Only digested rows have a parent, so the index stays small.
-- (No foreign key on purpose: a member may be written a few milliseconds
-- before its leader's transaction commits.)
CREATE INDEX notifications_digest_parent_idx ON notifications (digest_parent_id)
  WHERE digest_parent_id IS NOT NULL;
