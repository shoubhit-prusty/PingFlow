-- Tenants are the apps that call PingFlow (e.g. QuickBite).
-- Users are the people those apps want to notify.

CREATE TABLE tenants (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name           TEXT NOT NULL,
  -- SHA-256 of the API key. The plaintext key is shown once and never stored.
  api_key_hash   TEXT NOT NULL,
  -- First few characters of the key (e.g. "pf_a1B2c3"), safe to show in logs
  -- and dashboards so people can tell keys apart.
  api_key_prefix TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at     TIMESTAMPTZ
);

-- INDEX: every authenticated request looks a tenant up by key hash.
-- UNIQUE also guarantees two tenants can never share a key.
CREATE UNIQUE INDEX tenants_api_key_hash_idx ON tenants (api_key_hash);


CREATE TABLE users (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- The tenant's own id for this user (e.g. QuickBite's customer id).
  -- Tenants send us their ids; they never need to know ours.
  external_id       TEXT NOT NULL,
  email             TEXT,
  phone             TEXT,
  push_token        TEXT,
  -- Used for quiet hours: "no marketing 22:00-08:00" means the USER's local time.
  timezone          TEXT NOT NULL DEFAULT 'UTC',
  quiet_hours_start TIME,
  quiet_hours_end   TIME,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- INDEX: "find user X of tenant Y" happens on every notification request.
-- UNIQUE stops a tenant from creating the same user twice.
-- Its leading column (tenant_id) also covers the tenant_id foreign key.
CREATE UNIQUE INDEX users_tenant_external_idx ON users (tenant_id, external_id);
