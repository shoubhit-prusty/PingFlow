-- Add 'queued' to the delivery statuses: it means "saved and handed to the
-- queue, waiting for a worker".
--
-- Why a new migration instead of editing 003? 003 has already run on every
-- database that exists. The runner never re-runs an applied file, so editing
-- it would change nothing there, and fresh databases would silently end up
-- different from old ones. Applied migrations are history: never edit them.

ALTER TABLE deliveries DROP CONSTRAINT deliveries_status_check;

ALTER TABLE deliveries ADD CONSTRAINT deliveries_status_check
  CHECK (status IN ('pending', 'queued', 'sending', 'sent', 'failed', 'dead'));
