// All background work in one process, for local development:
//   npm run workers   (relay + router + delivery workers)
// In production you'd run them separately so each can scale on its own.

import { startRelay } from './outboxRelay.js';
import { createRouteWorkers, createDeliveryWorkers, closeWorkers } from './createWorkers.js';
import { onShutdown } from './lifecycle.js';
import { startMetricsServer } from '../utils/metricsServer.js';
import { logger } from '../utils/logger.js';
import { config } from '../utils/config.js';

const stopRelay = startRelay();
const routers = createRouteWorkers();
const deliverers = createDeliveryWorkers();
const stopMetrics = startMetricsServer();

logger.info(
  { priorityLanes: config.PRIORITY_LANES, queues: [...routers, ...deliverers].map((w) => w.name) },
  'Relay, router and delivery workers ready',
);

// Order matters: stop taking new work first, let in-flight jobs finish,
// then the metrics server, then (in onShutdown) queues, Postgres, Redis.
onShutdown('Workers', [
  stopRelay,
  () => closeWorkers(routers),
  () => closeWorkers(deliverers),
  stopMetrics,
]);
