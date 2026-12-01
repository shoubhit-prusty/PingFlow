import { pool } from './pool.js';

// ---- Written by the API (inside one transaction, hence `client`) ----

export async function insertNotification(client, n) {
  const { rows } = await client.query(
    `INSERT INTO notifications
       (tenant_id, user_id, category, priority, channels, idempotency_key,
        request_hash, template_name, data, scheduled_at,
        id, status, digest_window_sec, digest_parent_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id, status, digest_parent_id, created_at`,
    [
      n.tenantId,
      n.userId,
      n.category,
      n.priority,
      n.channels,
      n.idempotencyKey,
      n.requestHash,
      n.templateName,
      n.data,
      n.scheduledAt ?? null,
      n.id,
      n.status ?? 'pending',
      n.digestWindowSec ?? null,
      n.digestParentId ?? null,
    ],
  );
  return rows[0];
}

// The row that already owns this idempotency key (uses the UNIQUE index).
export async function findNotificationByIdempotencyKey(tenantId, idempotencyKey) {
  const { rows } = await pool.query(
    `SELECT id, status, digest_parent_id, request_hash
       FROM notifications WHERE tenant_id = $1 AND idempotency_key = $2`,
    [tenantId, idempotencyKey],
  );
  return rows[0] ?? null;
}

// ---- Reads ----

// One notification with all its deliveries, scoped to the tenant.
// json_agg folds the delivery rows into one JSON array: one round trip.
export async function findNotification(tenantId, id) {
  const { rows } = await pool.query(
    `SELECT n.id, n.status, n.category, n.priority, n.channels, n.template_name,
            n.scheduled_at, n.created_at, n.digest_parent_id, n.digest,
            u.external_id AS user_external_id,
            COALESCE(
              json_agg(
                json_build_object(
                  'id', d.id,
                  'channel', d.channel,
                  'provider', d.provider,
                  'status', d.status,
                  'attempts', d.attempts,
                  'lastError', d.last_error,
                  'notBefore', d.not_before,
                  'deliveredAt', d.delivered_at
                ) ORDER BY d.channel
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

// ---- Used by the router ----

export async function findNotificationForRouting(notificationId) {
  const { rows } = await pool.query(
    `SELECT n.id, n.status, n.priority, n.category, n.channels, n.data, n.digest_window_sec,
            u.id AS user_id, u.email, u.phone, u.push_token,
            u.timezone, u.quiet_hours_start, u.quiet_hours_end
       FROM notifications n
       JOIN users u ON u.id = n.user_id
      WHERE n.id = $1`,
    [notificationId],
  );
  return rows[0] ?? null;
}

/**
 * Create one delivery per planned channel, IDEMPOTENTLY: ON CONFLICT DO
 * NOTHING on (notification_id, channel), so if the router runs twice for the
 * same notification (a retry after a crash) it creates nothing new.
 * Returns ALL deliveries of the notification (new or existing).
 */
export async function insertDeliveries(notificationId, plans) {
  await pool.query(
    `INSERT INTO deliveries (notification_id, channel, status, last_error, not_before)
     SELECT $1, channel, status, last_error, not_before
       FROM unnest($2::text[], $3::text[], $4::text[], $5::timestamptz[])
            AS p(channel, status, last_error, not_before)
     ON CONFLICT (notification_id, channel) DO NOTHING`,
    [
      notificationId,
      plans.map((p) => p.channel),
      plans.map((p) => p.status),
      plans.map((p) => p.reason ?? null),
      plans.map((p) => p.notBefore ?? null),
    ],
  );
  const { rows } = await pool.query(
    'SELECT id, channel, status, not_before FROM deliveries WHERE notification_id = $1',
    [notificationId],
  );
  return rows;
}

/**
 * Digest leader: count the members folded into it and store
 * { count, items } on the leader for rendering. Recomputed from the members
 * every time, so a retried route job writes the same result (idempotent).
 * Items are capped: a digest of 500 likes shows the first few.
 */
export async function buildDigest(leaderId, leaderData, maxItems = 20) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS members,
            COALESCE(
              (SELECT json_agg(data ORDER BY created_at)
                 FROM (SELECT data, created_at FROM notifications
                        WHERE digest_parent_id = $1 ORDER BY created_at LIMIT $2) first_members),
              '[]') AS items
       FROM notifications WHERE digest_parent_id = $1`,
    [leaderId, maxItems - 1],
  );
  const digest = { count: 1 + rows[0].members, items: [leaderData, ...rows[0].items] };
  await pool.query('UPDATE notifications SET digest = $2 WHERE id = $1', [leaderId, digest]);
  return digest;
}

// ---- Used by the delivery worker ----

// Everything needed to send one delivery, in one query.
// LEFT JOIN on templates so a deleted template shows up as NULL (and the
// delivery fails with a clear error) instead of the row vanishing.
export async function findDeliveryForSending(deliveryId) {
  const { rows } = await pool.query(
    `SELECT d.id, d.channel, d.status, d.notification_id, d.not_before,
            n.data, n.digest, n.template_name, n.category, n.priority,
            n.created_at, n.scheduled_at,
            u.id AS user_id, u.email, u.phone, u.push_token,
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
// and changes nothing. 'sent', 'failed' and 'skipped' are terminal.

export async function markDeliverySent(deliveryId, provider) {
  await pool.query(
    `UPDATE deliveries
        SET status = 'sent', provider = $2, attempts = attempts + 1,
            delivered_at = now(), last_error = NULL, updated_at = now()
      WHERE id = $1 AND status NOT IN ('sent', 'failed', 'skipped')`,
    [deliveryId, provider],
  );
}

// A failed attempt that WILL be retried: stays 'queued', remembers the error.
export async function recordFailedAttempt(deliveryId, provider, error) {
  await pool.query(
    `UPDATE deliveries
        SET provider = $2, attempts = attempts + 1, last_error = $3, updated_at = now()
      WHERE id = $1 AND status NOT IN ('sent', 'failed', 'skipped')`,
    [deliveryId, provider, error],
  );
}

// The final failure: no more retries.
export async function markDeliveryFailed(deliveryId, provider, error) {
  await pool.query(
    `UPDATE deliveries
        SET status = 'failed', provider = $2, attempts = attempts + 1,
            last_error = $3, updated_at = now()
      WHERE id = $1 AND status NOT IN ('sent', 'failed', 'skipped')`,
    [deliveryId, provider, error],
  );
}

export async function setNotificationStatus(notificationId, status) {
  await pool.query(
    `UPDATE notifications SET status = $2
      WHERE id = $1 AND status IN ('pending', 'processing')`,
    [notificationId, status],
  );
}

/**
 * Derive the notification's status from its deliveries:
 *   any delivery still open           -> processing
 *   all final, at least one sent       -> completed
 *   all final, none sent, some failed  -> failed
 *   all skipped (e.g. user opted out)  -> cancelled
 *
 * Safe when two channels finish at the same moment: each worker calls this
 * AFTER committing its own delivery update, so whichever statement starts
 * last sees both results. Final states are never overwritten.
 */
export async function refreshNotificationStatus(notificationId) {
  await pool.query(
    `UPDATE notifications n
        SET status = CASE
              WHEN agg.open > 0   THEN 'processing'
              WHEN agg.sent > 0   THEN 'completed'
              WHEN agg.failed > 0 THEN 'failed'
              ELSE 'cancelled'
            END
       FROM (SELECT count(*) AS total,
                    count(*) FILTER (WHERE status IN ('pending', 'queued', 'sending')) AS open,
                    count(*) FILTER (WHERE status = 'sent') AS sent,
                    count(*) FILTER (WHERE status IN ('failed', 'dead')) AS failed
               FROM deliveries
              WHERE notification_id = $1) agg
      WHERE n.id = $1
        AND agg.total > 0
        AND n.status IN ('pending', 'processing')`,
    [notificationId],
  );
}
