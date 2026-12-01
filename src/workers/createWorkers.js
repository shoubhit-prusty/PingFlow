import { Worker } from 'bullmq';
import { CHANNELS, LANES, ROUTE_STAGE, queueName } from '../queue/queues.js';
import { bullConnection } from '../cache/redis.js';
import { routeNotification } from './processRoute.js';
import { processDelivery } from './processDelivery.js';
import { backoffDelay } from '../utils/backoff.js';
import { config } from '../utils/config.js';

// attemptsMade counts finished attempts, so this run is attemptsMade + 1.
const attemptInfo = (job) => ({
  attempt: job.attemptsMade + 1,
  maxAttempts: job.opts.attempts ?? 1,
});

function workerOptions(concurrency) {
  return {
    connection: bullConnection(),
    prefix: config.QUEUE_PREFIX,
    concurrency,
    settings: {
      // Called by BullMQ for jobs whose backoff type is our custom 'jitter'.
      backoffStrategy: (attemptsMade) =>
        backoffDelay(attemptsMade, {
          baseMs: config.RETRY_BASE_DELAY_MS,
          maxMs: config.RETRY_MAX_DELAY_MS,
        }),
    },
  };
}

// One BullMQ Worker per lane. Each has its OWN concurrency slots: when the
// bulk lane is busy with 5,000 jobs, the critical lane's workers are idle and
// pick up an OTP immediately. That reserved capacity is the point of lanes.
//
// With PRIORITY_LANES=false everything goes to the default lane, so only the
// default-lane workers are started. Every BullMQ worker holds two Redis
// connections, and free Redis plans allow only a few dozen: 15 lane workers
// would use 30 on their own. (Switching lanes off with jobs still waiting in
// the critical/bulk queues would strand them; drain first.)
const activeLanes = () => (config.PRIORITY_LANES ? LANES : ['default']);

export function createRouteWorkers({ concurrency = config.WORKER_CONCURRENCY } = {}) {
  return activeLanes().map(
    (lane) =>
      new Worker(
        queueName(ROUTE_STAGE, lane),
        (job) => routeNotification(job.data.notificationId, attemptInfo(job)),
        workerOptions(concurrency),
      ),
  );
}

export function createDeliveryWorkers({
  channels = CHANNELS,
  concurrency = config.WORKER_CONCURRENCY,
} = {}) {
  return channels.flatMap((channel) =>
    activeLanes().map(
      (lane) =>
        new Worker(
          queueName(channel, lane),
          (job) => processDelivery(job.data.deliveryId, attemptInfo(job)),
          workerOptions(concurrency),
        ),
    ),
  );
}

export async function closeWorkers(workers) {
  await Promise.all(workers.map((w) => w.close()));
}
