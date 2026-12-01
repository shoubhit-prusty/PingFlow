import { pool } from './pool.js';

// ---- Writes used by the API (inside one transaction, hence `client`) ----

// Tenants identify users by their own id. Create the user on first sight,
// or refresh their email if it changed. Uses users_tenant_external_idx.
export async function upsertUser(client, tenantId, { externalId, email }) {
  const { rows } = await client.query(
    `INSERT INTO users (tenant_id, external_id, email)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, external_id) DO UPDATE SET email = EXCLUDED.email
     RETURNING id`,
    [tenantId, externalId, email],
  );
  return rows[0].id;
}

export async function insertNotification(client, n) {
  const { rows } = await client.query(
    `INSERT INTO notifications
       (tenant_id, user_id, category, priority, idempotency_key, request_hash, template_name, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, status, created_at`,
    [
      n.tenantId,
      n.userId,
      n.category,
      n.priority,
      n.idempotencyKey,
      n.requestHash,
      n.templateName,
      n.data,
    ],
  );
  return rows[0];
}

// The row that already owns this idempotency key (uses the UNIQUE index).
export async function findNotificationByIdempotencyKey(tenantId, idempotencyKey) {
  const { rows } = await pool.query(
    `SELECT id, request_hash FROM notifications WHERE tenant_id = $1 AND idempotency_key = $2`,
    [tenantId, idempotencyKey],
  );
  return rows[0] ?? null;
}

export async function insertDelivery(client, notificationId, channel) {
  const { rows } = await client.query(
    `INSERT INTO deliveries (notification_id, channel, status)
     VALUES ($1, $2, 'queued')
     RETURNING id`,
    [notificationId, channel],
  );
  return rows[0].id;
}

// ---- Reads ----

// One notification with all its deliveries, scoped to the tenant.
// json_agg folds the delivery rows into one JSON array, so this is a single
// round trip instead of 1 + N queries.
export async function findNotification(tenantId, id) {
  const { rows } = await pool.query(
    `SELECT n.id, n.status, n.category, n.priority, n.template_name,
            n.created_at, u.external_id AS user_external_id,
            COALESCE(
              json_agg(
                json_build_object(
                  'id', d.id,
                  'channel', d.channel,
                  'provider', d.provider,
                  'status', d.status,
                  'attempts', d.attempts,
                  'lastError', d.last_error,
                  'deliveredAt', d.delivered_at
                ) ORDER BY d.created_at
              ) FILTER (WHERE d.id IS NOT NULL),
              '[]'
            ) AS deliveries
       FROM notifications n
       JOIN users u ON u.id = n.user_id
       LEFT JOIN deliveries d ON d.notification_id = n.id
      WHERE n.id = $1 AND n.tenant_id = $2
      GROUP BY n.id, u.external_id`,
    [id, tenantId],
  );
  return rows[0] ?? null;
}

// ---- Used by the email worker ----

// Everything the worker needs to send one delivery, in one query.
// LEFT JOIN on templates so a deleted template shows up as NULL (and the
// delivery fails with a clear error) instead of the row vanishing.
export async function findDeliveryForSending(deliveryId) {
  const { rows } = await pool.query(
    `SELECT d.id, d.channel, d.status, d.notification_id,
            n.data, n.template_name,
            u.email,
            t.channel AS template_channel, t.subject AS template_subject, t.body AS template_body
       FROM deliveries d
       JOIN notifications n ON n.id = d.notification_id
       JOIN users u ON u.id = n.user_id
       LEFT JOIN templates t
              ON t.tenant_id = n.tenant_id
             AND t.name = n.template_name
             AND t.channel = d.channel
      WHERE d.id = $1`,
    [deliveryId],
  );
  return rows[0] ?? null;
}

// The status updates below are IDEMPOTENT: each has a WHERE guard so running
// it a second time (a duplicate job, a retry after a crash) matches no rows
// and changes nothing. 'sent' and 'failed' are terminal: once there, a
// delivery never moves again and attempts are never double-counted.

export async function markDeliverySent(deliveryId, provider) {
  await pool.query(
    `UPDATE deliveries
        SET status = 'sent', provider = $2, attempts = attempts + 1,
            delivered_at = now(), last_error = NULL, updated_at = now()
      WHERE id = $1 AND status NOT IN ('sent', 'failed')`,
    [deliveryId, provider],
  );
}

// A failed attempt that WILL be retried: stays 'queued', remembers the error.
export async function recordFailedAttempt(deliveryId, provider, error) {
  await pool.query(
    `UPDATE deliveries
        SET provider = $2, attempts = attempts + 1, last_error = $3, updated_at = now()
      WHERE id = $1 AND status NOT IN ('sent', 'failed')`,
    [deliveryId, provider, error],
  );
}

// The final failure: no more retries.
export async function markDeliveryFailed(deliveryId, provider, error) {
  await pool.query(
    `UPDATE deliveries
        SET status = 'failed', provider = $2, attempts = attempts + 1,
            last_error = $3, updated_at = now()
      WHERE id = $1 AND status NOT IN ('sent', 'failed')`,
    [deliveryId, provider, error],
  );
}

// Only moves a notification out of a non-final state ('completed', 'failed'
// and 'cancelled' are final).
export async function setNotificationStatus(notificationId, status) {
  await pool.query(
    `UPDATE notifications SET status = $2
      WHERE id = $1 AND status IN ('pending', 'processing')`,
    [notificationId, status],
  );
}
