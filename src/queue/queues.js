import { Queue } from 'bullmq';
import { bullConnection } from '../cache/redis.js';
import { config } from '../utils/config.js';

// Pipeline stages. Each stage has one queue per priority lane.
//   route-<lane>   notification -> router (preferences, quiet hours)
//   email-<lane>   delivery     -> email provider
//   sms-<lane>     delivery     -> SMS provider
//   push-<lane>    delivery     -> push provider
//   in_app-<lane>  delivery     -> inbox table + real-time push
export const CHANNELS = ['email', 'sms', 'push', 'in_app'];
export const ROUTE_STAGE = 'route';
export const STAGES = [ROUTE_STAGE, ...CHANNELS];

// Priority lanes. Separate queues + separate workers per lane means a
// backlog of 5,000 bulk jobs can't take the capacity an OTP needs.
export const LANES = ['critical', 'default', 'bulk'];

// Jobs that used up every attempt land here, with the error. Nothing
// consumes it automatically: it's for people to inspect and replay.
export const DEAD_LETTER_QUEUE = 'dead-letter';

// Name of our custom backoff strategy (see utils/backoff.js).
export const BACKOFF_TYPE = 'jitter';

// Smaller number = more urgent. Also stored on outbox rows.
export const PRIORITY_RANK = { critical: 0, high: 1, normal: 2, bulk: 3 };

export function laneFor(priority) {
  if (!config.PRIORITY_LANES) return 'default'; // one shared FIFO queue
  if (priority === 'critical') return 'critical';
  if (priority === 'bulk') return 'bulk';
  return 'default'; // high + normal
}

export const queueName = (stage, lane) => `${stage}-${lane}`;

export const allQueueNames = () =>
  STAGES.flatMap((stage) => LANES.map((lane) => queueName(stage, lane)));

const producerConnection = {
  ...bullConnection(),
  // If Redis is down, fail add() right away instead of buffering in memory.
  enableOfflineQueue: false,
};

const queues = new Map();

// Queue objects are created on first use and reused (each holds a connection).
export function getQueue(name) {
  if (!queues.has(name)) {
    const isDeadLetter = name === DEAD_LETTER_QUEUE;
    queues.set(
      name,
      new Queue(name, {
        connection: producerConnection,
        prefix: config.QUEUE_PREFIX,
        defaultJobOptions: isDeadLetter
          ? { removeOnComplete: false, removeOnFail: false }
          : {
              attempts: config.DELIVERY_MAX_ATTEMPTS,
              backoff: { type: BACKOFF_TYPE },
              // Keep some finished jobs for debugging, but bounded.
              removeOnComplete: 1000,
              removeOnFail: 5000,
            },
      }),
    );
  }
  return queues.get(name);
}

export async function closeQueues() {
  await Promise.all([...queues.values()].map((q) => q.close()));
  queues.clear();
}

// Wipes every queue under the current prefix. For tests and benchmarks only.
export async function obliterateAllQueues() {
  for (const name of [...allQueueNames(), DEAD_LETTER_QUEUE]) {
    await getQueue(name).obliterate({ force: true });
  }
}
