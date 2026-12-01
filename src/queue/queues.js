import { Queue } from 'bullmq';
import { bullConnection } from '../cache/redis.js';
import { config } from '../utils/config.js';

export const EMAIL_QUEUE = 'email';
export const EMAIL_DLQ = 'email-dlq';

// Name of our custom backoff strategy (see utils/backoff.js and the worker's
// backoffStrategy setting).
export const BACKOFF_TYPE = 'jitter';

const producerConnection = {
  ...bullConnection(),
  // If Redis is down, fail the add() right away instead of buffering it in
  // memory and hanging the caller.
  enableOfflineQueue: false,
};

// Email jobs. Published by the outbox relay, consumed by the email worker.
export const emailQueue = new Queue(EMAIL_QUEUE, {
  connection: producerConnection,
  prefix: config.QUEUE_PREFIX,
  defaultJobOptions: {
    attempts: config.EMAIL_MAX_ATTEMPTS,
    backoff: { type: BACKOFF_TYPE },
    // Keep some finished jobs for debugging, but don't let Redis grow forever.
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
});

// Dead-letter queue: jobs that used up every attempt land here, with the
// error. Nothing consumes it automatically: it's for people to inspect and,
// once the cause is fixed, replay.
export const emailDeadLetterQueue = new Queue(EMAIL_DLQ, {
  connection: producerConnection,
  prefix: config.QUEUE_PREFIX,
  defaultJobOptions: { removeOnComplete: false, removeOnFail: false },
});
