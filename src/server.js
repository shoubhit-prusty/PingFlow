import { buildApp } from './app.js';
import { config } from './utils/config.js';
import { logger } from './utils/logger.js';
import { pool } from './db/pool.js';
import { redis } from './cache/redis.js';
import { closeQueues } from './queue/queues.js';
import {
  createDeliveryWorkers,
  createRouteWorkers,
  closeWorkers,
} from './workers/createWorkers.js';
import { startRelay } from './workers/outboxRelay.js';
import { markShuttingDown } from './api/health.js';

const app = buildApp();

// Optional background work inside this API process. Normally the separate
// worker process (npm run workers) does it.
//   EMBED_ALL_WORKERS   relay + router + every delivery worker: for hosts
//                       without background workers (free PaaS plans)
//   EMBED_INAPP_WORKER  in-app deliveries only (multi-instance demo)
let stopRelay = async () => {};
let embeddedWorkers = [];
if (config.EMBED_ALL_WORKERS) {
  stopRelay = startRelay();
  embeddedWorkers = [...createRouteWorkers(), ...createDeliveryWorkers()];
} else if (config.EMBED_INAPP_WORKER) {
  embeddedWorkers = createDeliveryWorkers({ channels: ['in_app'] });
}

// Graceful shutdown on SIGTERM (what Docker / Kubernetes send) or Ctrl+C:
//   1. /health starts answering 503, and we wait SHUTDOWN_DRAIN_MS so the
//      load balancer notices and stops sending NEW traffic here
//   2. app.close(): stop accepting connections, let in-flight requests finish
//      (new ones get 503), close WebSockets with 1001 "going away" so
//      clients reconnect to another instance
//   3. embedded workers finish their in-flight jobs
//   4. close queues, the Postgres pool and Redis
// Without this, every deploy would cut requests and jobs off halfway.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');

  // If something hangs during shutdown, don't hang forever.
  const forceExit = setTimeout(() => {
    logger.error('Shutdown took too long, forcing exit');
    process.exit(1);
  }, 10000 + config.SHUTDOWN_DRAIN_MS);
  forceExit.unref();

  try {
    markShuttingDown();
    if (config.SHUTDOWN_DRAIN_MS > 0) {
      logger.info({ ms: config.SHUTDOWN_DRAIN_MS }, 'Draining: reporting unhealthy before closing');
      await new Promise((r) => setTimeout(r, config.SHUTDOWN_DRAIN_MS));
    }
    await app.close();
    await stopRelay();
    await closeWorkers(embeddedWorkers);
    await closeQueues();
    await pool.end();
    await redis.quit();
    logger.info('Shutdown complete');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

try {
  await app.listen({ host: config.HOST, port: config.PORT });
  logger.info(
    {
      realtimePubSub: config.REALTIME_PUBSUB,
      embeddedWorkers: embeddedWorkers.map((w) => w.name),
      embeddedRelay: config.EMBED_ALL_WORKERS,
    },
    'Background work settings',
  );
} catch (err) {
  logger.error({ err }, 'Failed to start server');
  process.exit(1);
}
