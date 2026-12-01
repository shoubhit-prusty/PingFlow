// Outbox relay: moves committed outbox rows into BullMQ.
//
// Guarantee: AT-LEAST-ONCE. A row is marked published only after BullMQ
// accepted it. If we crash after publishing but before the UPDATE commits,
// the row stays unpublished and is published again next time. Duplicates are
// absorbed downstream:
//   - jobId = deliveryId, so BullMQ ignores a job id it already has;
//   - the worker checks the delivery status, so even a re-created job
//     never sends the same email twice.

import { withTransaction } from '../db/pool.js';
import { lockUnpublishedBatch, markPublished } from '../db/outbox.js';
import { emailQueue, EMAIL_QUEUE } from '../queue/queues.js';
import { maybeCrash } from '../utils/faults.js';

const queues = { [EMAIL_QUEUE]: emailQueue };

// Publish one batch. Returns how many rows were published.
export async function relayOnce({ batchSize = 100 } = {}) {
  return withTransaction(async (client) => {
    const rows = await lockUnpublishedBatch(client, batchSize);
    if (rows.length === 0) return 0;

    for (const { payload } of rows) {
      const queue = queues[payload.queue];
      if (!queue) throw new Error(`Outbox row for unknown queue "${payload.queue}"`);
      await queue.add(payload.jobName, payload.data, { jobId: payload.jobId });
    }

    maybeCrash('relay_after_publish'); // the at-least-once window, for demos

    await markPublished(
      client,
      rows.map((r) => r.id),
    );
    return rows.length;
  });
}
