// Outbox relay process:  npm run relay
// Polls the outbox and publishes new rows to BullMQ. Safe to run several
// copies at once (FOR UPDATE SKIP LOCKED gives each its own rows).

import { setTimeout as sleep } from 'node:timers/promises';
import { relayOnce } from './outboxRelay.js';
import { emailQueue } from '../queue/queues.js';
import { pool } from '../db/pool.js';
import { logger } from '../utils/logger.js';

const BATCH_SIZE = 100;
// Polling adds up to this much latency. Postgres LISTEN/NOTIFY could wake us
// instantly instead; polling is simpler and self-healing, so we start here.
const IDLE_POLL_MS = 200;
const ERROR_BACKOFF_MS = 2000;

let running = true;

async function loop() {
  logger.info('Outbox relay started');
  while (running) {
    try {
      const published = await relayOnce({ batchSize: BATCH_SIZE });
      if (published > 0) logger.info({ published }, 'Published outbox messages');
      // A full batch means there's probably more waiting: go again at once.
      if (published < BATCH_SIZE) await sleep(IDLE_POLL_MS);
    } catch (err) {
      // Postgres or Redis hiccup: nothing is lost (rows stay unpublished).
      logger.error({ err: err.message }, 'Outbox relay pass failed, will retry');
      await sleep(ERROR_BACKOFF_MS);
    }
  }
  await emailQueue.close();
  await pool.end();
  logger.info('Outbox relay stopped');
}

function stop(signal) {
  logger.info({ signal }, 'Outbox relay shutting down');
  running = false; // finish the current batch, then exit the loop
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));

await loop();
