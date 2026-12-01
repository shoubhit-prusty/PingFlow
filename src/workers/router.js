// Router process:  npm run router
// Consumes route-<lane> queues: preferences, quiet hours, one job per channel.

import { createRouteWorkers, closeWorkers } from './createWorkers.js';
import { onShutdown } from './lifecycle.js';
import { logger } from '../utils/logger.js';

const workers = createRouteWorkers();
logger.info({ queues: workers.map((w) => w.name) }, 'Router ready');
onShutdown('Router', [() => closeWorkers(workers)]);
