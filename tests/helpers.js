import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { buildApp } from '../src/app.js';
import { createTenant } from '../src/services/tenants.js';
import { deleteTenant } from '../src/db/tenants.js';
import { pool } from '../src/db/pool.js';
import { redis } from '../src/cache/redis.js';
import { closeQueues, obliterateAllQueues } from '../src/queue/queues.js';
import { closeMailer } from '../src/services/mailer.js';
import { resetAllMockModes } from '../src/services/providers/index.js';
import { routeNotification } from '../src/workers/processRoute.js';

const MAILHOG_API = 'http://localhost:8025/api/v2';

// Starts the app and gives back a supertest client plus helpers and cleanup.
// Every tenant created through it is deleted afterwards (ON DELETE CASCADE
// removes their templates, users, notifications and deliveries too).
export async function setupTestApp() {
  const app = buildApp();
  await app.ready();
  const tenantIds = [];

  const t = {
    app,
    http: () => request(app.server),

    async newTenant(name = 'Test Tenant') {
      const { tenant, apiKey } = await createTenant(name);
      tenantIds.push(tenant.id);
      return { tenant, apiKey };
    },

    // A tenant with an 'order_confirmed' template for email, SMS, push and in-app.
    async newTenantWithTemplate(name = 'Test Tenant') {
      const created = await t.newTenant(name);
      const templates = [
        {
          channel: 'email',
          subject: 'Order {{orderId}} confirmed',
          body: '<p>Hi {{name}}, order {{orderId}} is on its way.</p>',
        },
        { channel: 'sms', body: 'Hi {{name}}, order {{orderId}} is on its way.' },
        { channel: 'push', subject: 'Order {{orderId}}', body: 'On its way, {{name}}!' },
        { channel: 'in_app', subject: 'Order {{orderId}}', body: 'Hi {{name}}, order {{orderId}} shipped.' },
      ];
      for (const tpl of templates) {
        await t
          .http()
          .post('/v1/templates')
          .set('X-API-Key', created.apiKey)
          .send({ name: 'order_confirmed', ...tpl });
      }
      return created;
    },

    // POST /v1/notifications with a fresh Idempotency-Key unless one is given.
    sendNotification(apiKey, body, idempotencyKey = randomUUID()) {
      return t
        .http()
        .post('/v1/notifications')
        .set('X-API-Key', apiKey)
        .set('Idempotency-Key', idempotencyKey)
        .send(body);
    },

    getNotification(apiKey, id) {
      return t
        .http()
        .get(`/v1/notifications/${id}`)
        .set('X-API-Key', apiKey)
        .then((r) => r.body);
    },

    // Run the router for a notification (what the route worker does) and
    // return its deliveries keyed by channel.
    async route(apiKey, notificationId) {
      await routeNotification(notificationId);
      const n = await t.getNotification(apiKey, notificationId);
      return Object.fromEntries(n.deliveries.map((d) => [d.channel, d]));
    },

    async close() {
      for (const id of tenantIds) await deleteTenant(id);
      // Outbox rows have no foreign key, so they outlive deleted tenants.
      await pool.query(
        `DELETE FROM outbox o WHERE NOT EXISTS
           (SELECT 1 FROM notifications n WHERE n.id::text = o.payload->>'jobId')`,
      );
      await resetAllMockModes();
      // Test queues live under their own prefix, so wiping them is safe.
      await obliterateAllQueues();
      await closeQueues();
      await app.close();
      await pool.end();
      await redis.quit();
      closeMailer();
    },
  };
  return t;
}

// A unique recipient per test, so searches only find that test's messages.
export const uniqueEmail = (label = 'user') => `${label}-${randomUUID()}@example.com`;
export const uniquePhone = () => `+9198${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;

export async function mailhogMessagesTo(address) {
  const res = await fetch(`${MAILHOG_API}/search?kind=to&query=${encodeURIComponent(address)}`);
  return (await res.json()).items;
}

// Poll until check() returns something truthy, or fail after timeoutMs.
export async function waitFor(check, { timeoutMs = 10000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
}
