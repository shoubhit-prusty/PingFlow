CREATE TABLE templates (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,            -- e.g. 'order_confirmed'
  channel    TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'push', 'in_app')),
  subject    TEXT,                     -- email/push title; NULL for SMS
  body       TEXT NOT NULL,            -- with {{variables}}
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- INDEX: templates are fetched by (tenant, name, channel) when sending.
-- UNIQUE: one 'order_confirmed' email template per tenant, not two.
CREATE UNIQUE INDEX templates_tenant_name_channel_idx ON templates (tenant_id, name, channel);


-- A user's opt-in/out per channel and category.
-- No row means "use the default" (allowed), so we only store exceptions.
CREATE TABLE preferences (
  user_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel  TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'push', 'in_app')),
  category TEXT NOT NULL,              -- e.g. 'marketing', 'order_updates'
  enabled  BOOLEAN NOT NULL,
  -- INDEX (via PRIMARY KEY): "may I send user U a marketing SMS?" is one
  -- exact lookup. The PK also prevents contradictory duplicate rows.
  PRIMARY KEY (user_id, channel, category)
);
