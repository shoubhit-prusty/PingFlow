import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { buildApp } from '../src/app.js';
import { createTenant } from '../src/services/tenants.js';
import { deleteTenant } from '../src/db/tenants.js';
import { pool } from '../src/db/pool.js';
import { redis } from '../src/cache/redis.js';
import { emailQueue, emailDeadLetterQueue } from '../src/queue/queues.js';
import { closeMailer } from '../src/services/mailer.js';
import { resetMockMode } from '../src/services/providers/mockEmail.js';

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

    // A tenant with an 'order_confirmed' email template, ready to send.
    async newTenantWithTemplate(name = 'Test Tenant') {
      const created = await t.newTenant(name);
      await t.http().post('/v1/templates').set('X-API-Key', created.apiKey).send({
        name: 'order_confirmed',
        subject: 'Order {{orderId}} confirmed',
        body: '<p>Hi {{name}}, order {{orderId}} is on its way.</p>',
      });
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

    async deliveryIdOf(apiKey, notificationId) {
      const res = await t.http().get(`/v1/notifications/${notificationId}`).set('X-API-Key', apiKey);
      return res.body.deliveries[0].id;
    },

    async close() {
      for (const id of tenantIds) await deleteTenant(id);
      // Outbox rows have no foreign key, so they outlive deleted tenants.
      await pool.query(
        `DELETE FROM outbox o
          WHERE NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.id::text = o.payload->>'jobId')`,
      );
      await resetMockMode();
      // Test queues live under their own prefix, so wiping them is safe.
      await emailQueue.obliterate({ force: true });
      await emailDeadLetterQueue.obliterate({ force: true });
      await emailQueue.close();
      await emailDeadLetterQueue.close();
      await app.close();
      await pool.end();
      await redis.quit();
      closeMailer();
    },
  };
  return t;
}

// A unique recipient per test, so MailHog searches only find that test's mail.
export const uniqueEmail = (label = 'user') => `${label}-${randomUUID()}@example.com`;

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
