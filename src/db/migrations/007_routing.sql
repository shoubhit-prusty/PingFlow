-- Part 5: routing, priority lanes, scheduling, more channels.

-- 1. Priority levels: 'low' becomes 'bulk' (marketing blasts), the lane that
--    must never delay 'critical' (OTP, security alerts).
ALTER TABLE notifications DROP CONSTRAINT notifications_priority_check;
UPDATE notifications SET priority = 'bulk' WHERE priority = 'low';
ALTER TABLE notifications ADD CONSTRAINT notifications_priority_check
  CHECK (priority IN ('critical', 'high', 'normal', 'bulk'));

-- 2. Which channels the tenant asked for. The router decides which of them
--    are actually used (preferences, missing contact details).
ALTER TABLE notifications ADD COLUMN channels TEXT[] NOT NULL DEFAULT '{email}';

-- 3. Deliveries:
--    'skipped'  = not sent on purpose (user opted out, no phone number...).
--                 Kept as a row so GET /notifications/:id explains WHY.
--    not_before = held back until this time (quiet hours).
ALTER TABLE deliveries DROP CONSTRAINT deliveries_status_check;
ALTER TABLE deliveries ADD CONSTRAINT deliveries_status_check
  CHECK (status IN ('pending', 'queued', 'sending', 'sent', 'failed', 'dead', 'skipped'));
ALTER TABLE deliveries ADD COLUMN not_before TIMESTAMPTZ;

-- 4. Outbox priority: 0 = critical ... 3 = bulk.
--    With priority lanes on, the relay publishes "ORDER BY priority, id", so
--    an OTP written after 5,000 marketing rows is still published first.
ALTER TABLE outbox ADD COLUMN priority SMALLINT NOT NULL DEFAULT 2;

-- INDEX (partial): serves the relay's "ORDER BY priority, id" over unpublished
-- rows only. The old (id) index stays for the lanes-off mode ("ORDER BY id").
CREATE INDEX outbox_unpublished_priority_idx ON outbox (priority, id)
  WHERE published_at IS NULL;
