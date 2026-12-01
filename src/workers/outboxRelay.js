// Outbox relay: moves committed outbox rows into BullMQ.
//
// Guarantee: AT-LEAST-ONCE. A row is marked published only after BullMQ
// accepted it. If we crash after publishing but before the UPDATE commits,
// the row stays unpublished and is published again next time. Duplicates are
// absorbed downstream: jobId dedupes in BullMQ, and the router and workers
// are idempotent.

import { setTimeout as sleep } from 'node:timers/promises';
import { withTransaction } from '../db/pool.js';
import { lockUnpublishedBatch, markPublished } from '../db/outbox.js';
import { getQueue, allQueueNames } from '../queue/queues.js';
import { maybeCrash } from '../utils/faults.js';
import { logger } from '../utils/logger.js';

const knownQueues = new Set(allQueueNames());

// Publish one batch. Returns how many rows were handled.
export async function relayOnce({ batchSize = 100 } = {}) {
  return withTransaction(async (client) => {
    const rows = await lockUnpublishedBatch(client, batchSize);
    if (rows.length === 0) return 0;

    // Group by queue and use addBulk: one Redis round trip per queue instead
    // of one per row. Matters when 5,000 rows are waiting.
    const byQueue = new Map();
    const now = Date.now();
    for (const { id, payload } of rows) {
      if (!knownQueues.has(payload.queue)) {
        // A "poison" row (e.g. written by an older version) must not block
        // the outbox forever. Log it loudly and let it be marked published.
        logger.error({ outboxId: id, queue: payload.queue }, 'Outbox row for unknown queue, skipping');
        continue;
      }
      const delay = payload.scheduledAt
        ? Math.max(0, new Date(payload.scheduledAt).getTime() - now)
        : 0;
      if (!byQueue.has(payload.queue)) byQueue.set(payload.queue, []);
      byQueue.get(payload.queue).push({
        name: payload.jobName,
        data: payload.data,
        opts: { jobId: payload.jobId, delay },
      });
    }
    for (const [queue, jobs] of byQueue) {
      await getQueue(queue).addBulk(jobs);
    }

    maybeCrash('relay_after_publish'); // the at-least-once window, for demos

    await markPublished(
      client,
      rows.map((r) => r.id),
    );
    return rows.length;
  });
}

/**
 * Poll the outbox until stopped. Returns an async stop() function that lets
 * the current batch finish before resolving.
 *
 * Polling adds up to idleMs of latency when idle. Postgres LISTEN/NOTIFY
 * could wake us instantly; polling is simpler and self-healing.
 */
export function startRelay({ batchSize = 100, idleMs = 200, errorBackoffMs = 2000 } = {}) {
  let running = true;
  const done = (async () => {
    logger.info('Outbox relay started');
    while (running) {
      try {
        const published = await relayOnce({ batchSize });
        if (published > 0) logger.debug({ published }, 'Published outbox messages');
        // A full batch means there's probably more waiting: go again at once.
        if (published < batchSize) await sleep(idleMs);
      } catch (err) {
        // Postgres or Redis hiccup: nothing is lost (rows stay unpublished).
        logger.error({ err: err.message }, 'Outbox relay pass failed, will retry');
        await sleep(errorBackoffMs);
      }
    }
    logger.info('Outbox relay stopped');
  })();

  return async function stop() {
    running = false;
    await done;
  };
}
