import { config } from '../utils/config.js';

// Outbox rows describe a queue job to publish:
//   { queue: 'route-critical', jobName: 'route', jobId: '<id>', data: {...}, scheduledAt? }
// The relay just copies them to BullMQ; it knows nothing about notifications.

// Must be called with the SAME client as the business writes, inside their
// transaction. That's the whole point: both commit, or neither does.
export async function insertOutboxMessage(client, payload, priority) {
  await client.query('INSERT INTO outbox (payload, priority) VALUES ($1, $2)', [payload, priority]);
}

// Lock up to `limit` unpublished rows for this transaction.
// - FOR UPDATE: other transactions can't publish these rows while we hold them.
// - SKIP LOCKED: rows another relay already holds are skipped instead of
//   waited on, so several relays can run in parallel without blocking.
// - With priority lanes on, most urgent first (outbox_unpublished_priority_idx);
//   otherwise strictly in insertion order (outbox_unpublished_idx).
export async function lockUnpublishedBatch(client, limit) {
  const order = config.PRIORITY_LANES ? 'priority, id' : 'id';
  const { rows } = await client.query(
    `SELECT id, payload
       FROM outbox
      WHERE published_at IS NULL
      ORDER BY ${order}
      LIMIT $1
      FOR UPDATE SKIP LOCKED`,
    [limit],
  );
  return rows;
}

export async function markPublished(client, ids) {
  await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])', [ids]);
}
