// Delivery worker process:  npm run worker
// Consumes <channel>-<lane> queues for email, SMS, push and in-app.
// The API only records work; this process does the slow part (providers),
// which is why the API answers fast and workers can be scaled separately.

import { createDeliveryWorkers, closeWorkers } from './createWorkers.js';
import { onShutdown } from './lifecycle.js';
import { startMetricsServer } from '../utils/metricsServer.js';
import { logger } from '../utils/logger.js';

const workers = createDeliveryWorkers();
const stopMetrics = startMetricsServer();
logger.info({ queues: workers.map((w) => w.name) }, 'Delivery workers ready');
onShutdown('Delivery worker', [() => closeWorkers(workers), stopMetrics]);
