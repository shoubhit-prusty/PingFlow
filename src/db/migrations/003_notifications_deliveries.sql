-- One row per "please notify this user" request from a tenant.
CREATE TABLE notifications (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category        TEXT NOT NULL,       -- 'otp', 'order_updates', 'marketing', ...
  -- Decides which queue it goes to: an OTP must not wait behind marketing.
  priority        TEXT NOT NULL DEFAULT 'normal'
                    CHECK (priority IN ('critical', 'high', 'normal', 'low')),
  -- Overall status. Per-channel detail lives in deliveries.
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled')),
  -- Sent by the client. Same key twice = same notification, not a duplicate.
  idempotency_key TEXT NOT NULL,
  -- What to send: a template name plus its variables.
  template_name   TEXT,
  data            JSONB NOT NULL DEFAULT '{}',
  scheduled_at    TIMESTAMPTZ,         -- NULL = send now
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- The database enforces "no duplicates", not just the app code. Two
  -- concurrent requests with the same key can't both insert: one gets a
  -- unique violation, which the API turns into "return the existing one".
  CONSTRAINT notifications_tenant_idempotency_key UNIQUE (tenant_id, idempotency_key)
);

-- INDEX: a user's notification history, newest first
-- (WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20).
-- Leading user_id also covers the user_id foreign key.
CREATE INDEX notifications_user_created_idx ON notifications (user_id, created_at DESC);

-- INDEX: a tenant's notification list, newest first (dashboard / list API).
CREATE INDEX notifications_tenant_created_idx ON notifications (tenant_id, created_at DESC);

-- INDEX (partial): the scheduler only ever asks "which pending scheduled
-- notifications are due?". Indexing just those rows keeps the index tiny,
-- because almost all notifications are immediate or already done.
CREATE INDEX notifications_due_idx ON notifications (scheduled_at)
  WHERE status = 'pending' AND scheduled_at IS NOT NULL;


-- One row per channel attempt of a notification (email, sms, push, in_app).
CREATE TABLE deliveries (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  channel         TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'push', 'in_app')),
  provider        TEXT,                -- which provider actually sent it (for failover)
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'dead')),
  attempts        INT NOT NULL DEFAULT 0,
  last_error      TEXT,
  delivered_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- INDEX: one delivery per channel per notification. This is what makes
-- workers idempotent: if a job runs twice, the second insert conflicts
-- instead of creating a second email. Also covers the notification_id FK.
CREATE UNIQUE INDEX deliveries_notification_channel_idx ON deliveries (notification_id, channel);

-- INDEX (partial): find failed / dead-lettered deliveries for retries and
-- the DLQ view, without indexing the millions of successful ones.
CREATE INDEX deliveries_failed_idx ON deliveries (updated_at)
  WHERE status IN ('failed', 'dead');
