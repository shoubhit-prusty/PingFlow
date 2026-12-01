// Router process:  npm run router
// Consumes route-<lane> queues: preferences, quiet hours, one job per channel.
// Set WORKER_METRICS_PORT to a different port than the delivery worker's when
// both run on one machine.

import { createRouteWorkers, closeWorkers } from './createWorkers.js';
import { onShutdown } from './lifecycle.js';
import { startMetricsServer } from '../utils/metricsServer.js';
import { logger } from '../utils/logger.js';

const workers = createRouteWorkers();
const stopMetrics = startMetricsServer();
logger.info({ queues: workers.map((w) => w.name) }, 'Router ready');
onShutdown('Router', [() => closeWorkers(workers), stopMetrics]);
