// Outbox rows describe a queue job to publish:
//   { queue: 'email', jobName: 'send-email', jobId: '<deliveryId>', data: {...} }
// The relay just copies them to BullMQ; it knows nothing about notifications.

// Must be called with the SAME client as the business writes, inside their
// transaction. That's the whole point: both commit, or neither does.
export async function insertOutboxMessage(client, payload) {
  await client.query('INSERT INTO outbox (payload) VALUES ($1)', [payload]);
}

// Lock up to `limit` unpublished rows for this transaction.
// - Uses the partial index outbox_unpublished_idx.
// - FOR UPDATE: other transactions can't publish these rows while we hold them.
// - SKIP LOCKED: rows another relay already holds are skipped instead of
//   waited on, so several relays can run in parallel without blocking.
export async function lockUnpublishedBatch(client, limit) {
  const { rows } = await client.query(
    `SELECT id, payload
       FROM outbox
      WHERE published_at IS NULL
      ORDER BY id
      LIMIT $1
      FOR UPDATE SKIP LOCKED`,
    [limit],
  );
  return rows;
}

export async function markPublished(client, ids) {
  await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])', [ids]);
}
