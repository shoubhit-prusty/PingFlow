-- Fingerprint of the request body that created the notification.
-- Lets us detect an Idempotency-Key being reused for a DIFFERENT request,
-- which is a client bug and must not be treated as a harmless retry.
-- Nullable: rows created before this migration have no hash.
ALTER TABLE notifications ADD COLUMN request_hash TEXT;
