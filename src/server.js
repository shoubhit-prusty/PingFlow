import { buildApp } from './app.js';
import { config } from './utils/config.js';
import { logger } from './utils/logger.js';
import { pool } from './db/pool.js';
import { redis } from './cache/redis.js';
import { closeQueues } from './queue/queues.js';
import { createDeliveryWorkers, closeWorkers } from './workers/createWorkers.js';

const app = buildApp();

// Optional: process in-app deliveries inside this API process (small
// deployments, and the multi-instance demo). Normally the worker does it.
const embeddedWorkers = config.EMBED_INAPP_WORKER
  ? createDeliveryWorkers({ channels: ['in_app'] })
  : [];

// Graceful shutdown: stop accepting new requests, let in-flight ones finish,
// close WebSockets (code 1001: clients reconnect to another instance), then
// close Postgres and Redis. Without this, a deploy or Ctrl+C can cut
// requests off halfway.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');

  // If something hangs during shutdown, don't hang forever.
  const forceExit = setTimeout(() => {
    logger.error('Shutdown took too long, forcing exit');
    process.exit(1);
  }, 10000);
  forceExit.unref();

  try {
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
