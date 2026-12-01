import { Worker } from 'bullmq';
import { EMAIL_QUEUE } from '../queue/queues.js';
import { bullConnection } from '../cache/redis.js';
import { processEmailDelivery } from './processEmail.js';
import { backoffDelay } from '../utils/backoff.js';
import { config } from '../utils/config.js';

// Builds the BullMQ worker for the email queue. Used by the worker process
// (emailWorker.js) and by tests.
export function createEmailWorker({ concurrency = 5 } = {}) {
  return new Worker(
    EMAIL_QUEUE,
    (job) =>
      processEmailDelivery(job.data.deliveryId, {
        // attemptsMade counts finished attempts, so this run is attemptsMade + 1.
        attempt: job.attemptsMade + 1,
        maxAttempts: job.opts.attempts ?? 1,
      }),
    {
      connection: bullConnection(),
      prefix: config.QUEUE_PREFIX,
      // Up to N emails in flight at once. Sending is mostly waiting on the
      // network, so a little concurrency helps a lot.
      concurrency,
      settings: {
        // Called by BullMQ for jobs whose backoff type is our custom 'jitter'.
        backoffStrategy: (attemptsMade) =>
          backoffDelay(attemptsMade, {
            baseMs: config.RETRY_BASE_DELAY_MS,
            maxMs: config.RETRY_MAX_DELAY_MS,
          }),
      },
    },
  );
}
