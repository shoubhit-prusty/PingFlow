// Email worker process. Runs separately from the API:
//   npm run worker
// The API only records work; this process does the slow part (talking to the
// provider). That's why the API answers in milliseconds even when email is
// slow, and why workers can be scaled independently.

import { createEmailWorker } from './createEmailWorker.js';
import { emailDeadLetterQueue, EMAIL_QUEUE } from '../queue/queues.js';
import { closeMailer } from '../services/mailer.js';
import { pool } from '../db/pool.js';
import { redis } from '../cache/redis.js';
import { logger } from '../utils/logger.js';

const worker = createEmailWorker();

worker.on('ready', () => logger.info({ queue: EMAIL_QUEUE }, 'Email worker ready'));
worker.on('error', (err) => logger.error({ err: err.message }, 'Worker error'));

// Graceful shutdown: worker.close() stops taking new jobs and waits for the
// ones in progress, so Ctrl+C never cuts an email off halfway.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Email worker shutting down');
  try {
    await worker.close();
    await emailDeadLetterQueue.close();
    await pool.end();
    await redis.quit();
    closeMailer();
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during worker shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
