import Fastify from 'fastify';
import { logger } from './utils/logger.js';
import { errorHandler } from './utils/errors.js';
import { healthRoutes } from './api/health.js';
import { meRoutes } from './api/me.js';
import { templateRoutes } from './api/templates.js';
import { notificationRoutes } from './api/notifications.js';
import { userRoutes } from './api/users.js';
import { adminRoutes } from './api/admin.js';
import { authenticate } from './middleware/auth.js';
import { config } from './utils/config.js';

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

  // Public: no API key needed.
  app.register(healthRoutes);

  // Everything under /v1 requires an API key. Fastify plugins are
  // encapsulated, so this hook applies only to routes registered inside
  // this block, never to /health.
  app.register(
    async (v1) => {
      v1.addHook('onRequest', authenticate);
      v1.register(meRoutes);
      v1.register(templateRoutes);
      v1.register(notificationRoutes);
      v1.register(userRoutes);
    },
    { prefix: '/v1' },
  );

  // Chaos switch for the mock provider. Off unless ADMIN_TOKEN is set, and
  // never available in production.
  if (config.ADMIN_TOKEN && config.NODE_ENV !== 'production') {
    app.register(adminRoutes, { prefix: '/admin' });
  }

  return app;
}
