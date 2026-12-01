import { buildApp } from './app.js';
import { config } from './utils/config.js';
import { logger } from './utils/logger.js';
import { pool } from './db/pool.js';
import { redis } from './cache/redis.js';
import { closeQueues } from './queue/queues.js';
import { createDeliveryWorkers, closeWorkers } from './workers/createWorkers.js';
import { markShuttingDown } from './api/health.js';

const app = buildApp();

// Optional: process in-app deliveries inside this API process (small
// deployments, and the multi-instance demo). Normally the worker does it.
const embeddedWorkers = config.EMBED_INAPP_WORKER
  ? createDeliveryWorkers({ channels: ['in_app'] })
  : [];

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
    { realtimePubSub: config.REALTIME_PUBSUB, embeddedInAppWorker: config.EMBED_INAPP_WORKER },
    'Realtime settings',
  );
} catch (err) {
  logger.error({ err }, 'Failed to start server');
  process.exit(1);
}
