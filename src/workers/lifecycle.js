import { closeQueues } from '../queue/queues.js';
import { closeMailer } from '../services/mailer.js';
import { pool } from '../db/pool.js';
import { redis } from '../cache/redis.js';
import { logger } from '../utils/logger.js';

/**
 * Graceful shutdown for background processes. On Ctrl+C / SIGTERM:
 *   1. run each stopper (stop the relay loop, close workers: these wait for
 *      in-flight jobs, so nothing is cut off halfway)
 *   2. close queues, Postgres, Redis, SMTP
 */
export function onShutdown(name, stoppers) {
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, `${name} shutting down`);

    const forceExit = setTimeout(() => {
      logger.error(`${name} shutdown took too long, forcing exit`);
      process.exit(1);
    }, 15000);
    forceExit.unref();

    try {
      for (const stop of stoppers) await stop();
      await closeQueues();
      await pool.end();
      await redis.quit();
      closeMailer();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, `Error during ${name} shutdown`);
      process.exit(1);
    }
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
