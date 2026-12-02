import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { logger } from './utils/logger.js';
import { errorHandler } from './utils/errors.js';
import { healthRoutes } from './api/health.js';
import { meRoutes } from './api/me.js';
import { templateRoutes } from './api/templates.js';
import { notificationRoutes } from './api/notifications.js';
import { userRoutes } from './api/users.js';
import { inboxRoutes } from './api/inbox.js';
import { adminRoutes } from './api/admin.js';
import { authenticate } from './middleware/auth.js';
import { rateLimit } from './middleware/rateLimit.js';
import { attachRealtime } from './realtime/server.js';
import { connectedSocketCount } from './realtime/hub.js';
import { register, registerApiGauges, httpRequestDuration } from './utils/metrics.js';
import { getQueue, allQueueNames, DEAD_LETTER_QUEUE } from './queue/queues.js';
import { config } from './utils/config.js';

const TEST_PAGE = new URL('../public/realtime-test.html', import.meta.url);

// Gauges read at scrape time; registered once per process.
let apiGaugesRegistered = false;
function ensureApiGauges() {
  if (apiGaugesRegistered) return;
  apiGaugesRegistered = true;
  registerApiGauges({
    socketCount: connectedSocketCount,
    // Queue depth: how much work is waiting, per queue and state.
    queueCounts: async () => {
      const names = [...allQueueNames(), DEAD_LETTER_QUEUE];
      const counts = await Promise.all(
        names.map((n) => getQueue(n).getJobCounts('waiting', 'delayed', 'active', 'failed')),
      );
      return Object.fromEntries(names.map((n, i) => [n, counts[i]]));
    },
  });
}

// Builds the app but does NOT start listening. Tests import this and use
// app.inject() to send fake requests without opening a real port.
export function buildApp() {
  const app = Fastify({
    loggerInstance: logger,
    // Every request gets an id that appears in all its log lines,
    // which makes it possible to trace one request through the logs.
    requestIdHeader: 'x-request-id',
  });

  // Turns thrown errors into consistent JSON: { error, message, details? }.
  app.setErrorHandler(errorHandler);

  // Declares request.tenant up front so every request object has the same
  // shape (Fastify recommends this for performance).
  app.decorateRequest('tenant', null);

  // Request timing for every route. `route` is the route TEMPLATE
  // (/v1/notifications/:id), not the URL, so the label stays low-cardinality.
  ensureApiGauges();
  app.addHook('onResponse', async (request, reply) => {
    httpRequestDuration.observe(
      {
        method: request.method,
        route: request.routeOptions.url ?? 'unmatched',
        status_code: reply.statusCode,
      },
      reply.elapsedTime / 1000,
    );
  });

  // Public: no API key needed.
  app.register(healthRoutes);

  // Prometheus scrape endpoint. In production keep it off the public
  // internet (internal network / separate port); it reveals queue sizes.
  if (config.METRICS_ENABLED) {
    app.get('/metrics', async (request, reply) =>
      reply.type(register.contentType).send(await register.metrics()),
    );
  }

  // Everything under /v1 requires an API key, then passes the tenant's rate
  // limit. Hooks run in the order added. Fastify plugins are encapsulated, so
  // these apply only to routes inside this block, never to /health.
  app.register(
    async (v1) => {
      v1.addHook('onRequest', authenticate);
      v1.addHook('onRequest', rateLimit);
      v1.register(meRoutes);
      v1.register(templateRoutes);
      v1.register(notificationRoutes);
      v1.register(userRoutes);
      v1.register(inboxRoutes);
    },
    { prefix: '/v1' },
  );

  // WebSocket endpoint /v1/realtime. Authenticated by its own short-lived
  // token (not the API key), checked during the HTTP upgrade.
  attachRealtime(app);

  // Chaos switch for the mock providers: dev only, and only with ADMIN_TOKEN.
  if (config.NODE_ENV !== 'production' && config.ADMIN_TOKEN) {
    app.register(adminRoutes, { prefix: '/admin' });
  }

  // Tiny page to try real-time notifications in a browser. Always in dev;
  // in production only when DEMO_PAGE=true (a public demo deployment).
  if (config.NODE_ENV !== 'production' || config.DEMO_PAGE) {
    app.get('/realtime-test', async (request, reply) =>
      reply.type('text/html; charset=utf-8').send(await readFile(TEST_PAGE, 'utf8')),
    );
  }

  return app;
}
