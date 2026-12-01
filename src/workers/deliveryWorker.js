// Delivery worker process:  npm run worker
// Consumes <channel>-<lane> queues for email, SMS and push.
// The API only records work; this process does the slow part (providers),
// which is why the API answers fast and workers can be scaled separately.

import { createDeliveryWorkers, closeWorkers } from './createWorkers.js';
import { onShutdown } from './lifecycle.js';
import { logger } from '../utils/logger.js';

const workers = createDeliveryWorkers();
logger.info({ queues: workers.map((w) => w.name) }, 'Delivery workers ready');
onShutdown('Delivery worker', [() => closeWorkers(workers)]);
