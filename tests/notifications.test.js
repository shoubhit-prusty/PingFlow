import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestApp, uniqueEmail, mailhogMessagesTo } from './helpers.js';
import { getQueue, DEAD_LETTER_QUEUE } from '../src/queue/queues.js';
import { relayOnce } from '../src/workers/outboxRelay.js';
import { processDelivery } from '../src/workers/processDelivery.js';
import { pool } from '../src/db/pool.js';

describe('Notifications API + email delivery', () => {
  let t;
  let tenant;
  let apiKey;

  const request = (overrides = {}) => ({
    user: { id: 'cust_42', email: uniqueEmail() },
    template: 'order_confirmed',
    data: { name: 'Asha', orderId: 'QB-1001' },
    ...overrides,
  });

  beforeAll(async () => {
    t = await setupTestApp();
    ({ tenant, apiKey } = await t.newTenantWithTemplate('Notifications Tenant'));
  });

  afterAll(() => t.close());

  const get = (id, key = apiKey) =>
    t.http().get(`/v1/notifications/${id}`).set('X-API-Key', key);

  it('accepts a notification (202) and saves it with an outbox row for the router', async () => {
    const res = await t.sendNotification(apiKey, request());

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ id: expect.any(String), status: 'pending' });
    expect(res.headers.location).toBe(`/v1/notifications/${res.body.id}`);

    const status = await get(res.body.id);
    expect(status.body).toMatchObject({
      id: res.body.id,
      status: 'pending',
      userId: 'cust_42',
      template: 'order_confirmed',
      priority: 'normal',
      channels: ['email'],
      scheduledAt: null,
      deliveries: [], // created by the router, not the API
    });

    const { rows } = await pool.query(
      `SELECT payload, priority FROM outbox WHERE payload->>'jobId' = $1`,
      [res.body.id],
    );
    expect(rows[0]).toEqual({
      priority: 2,
      payload: {
        queue: 'route-default',
        jobName: 'route',
        jobId: res.body.id,
        data: { notificationId: res.body.id },
        scheduledAt: null,
      },
    });
  });

  it('the relay publishes outbox rows to the route queue', async () => {
    const { body } = await t.sendNotification(apiKey, request());
    const routeQueue = getQueue('route-default');
    expect(await routeQueue.getJob(body.id)).toBeUndefined(); // API doesn't touch Redis

    expect(await relayOnce()).toBeGreaterThanOrEqual(1);
    expect((await routeQueue.getJob(body.id)).data).toEqual({ notificationId: body.id });
    expect(await relayOnce()).toBe(0); // nothing left to publish
  });

  it('rejects an unknown template (422)', async () => {
    const res = await t.sendNotification(apiKey, request({ template: 'nope' }));
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('template_not_found');
  });

  it('rejects data missing a template variable (422)', async () => {
    const res = await t.sendNotification(apiKey, request({ data: { name: 'Asha' } }));
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('template_render_error');
  });

  it('rejects an invalid body (400)', async () => {
    const res = await t.sendNotification(apiKey, {
      user: { id: 'x', email: 'not-an-email', phone: '12345' },
      priority: 'low',
    });
    expect(res.status).toBe(400);
    const paths = res.body.details.map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['user.email', 'user.phone', 'template', 'priority']));
  });

  it("returns 404 for another tenant's notification", async () => {
    const { body } = await t.sendNotification(apiKey, request());
    const { apiKey: otherKey } = await t.newTenant('Nosy Tenant');
    expect((await get(body.id, otherKey)).status).toBe(404);
  });

  it('returns 404 for a malformed id', async () => {
    expect((await get('not-a-uuid')).status).toBe(404);
  });

  it('routes and sends an email to MailHog with variables escaped', async () => {
    const to = uniqueEmail('xss');
    const { body } = await t.sendNotification(
      apiKey,
      request({ user: { id: 'cust_xss', email: to }, data: { name: '<b>Evil</b>', orderId: 'QB-2002' } }),
    );
    const { email } = await t.route(apiKey, body.id);
    expect(email.status).toBe('queued');

    expect(await processDelivery(email.id)).toMatchObject({ outcome: 'sent' });

    const after = (await get(body.id)).body;
    expect(after.status).toBe('completed');
    expect(after.deliveries[0]).toMatchObject({
      status: 'sent',
      provider: 'mock-email',
      attempts: 1,
      lastError: null,
      deliveredAt: expect.any(String),
    });

    const [message] = await mailhogMessagesTo(to);
    expect(message.Content.Headers.Subject[0]).toBe('Order QB-2002 confirmed');
    expect(message.Content.Headers['Message-ID'][0]).toBe(`<${email.id}@pingflow.local>`);
    expect(message.Content.Body).toContain('&lt;b&gt;Evil&lt;/b&gt;');
    expect(message.Content.Body).not.toContain('<b>Evil</b>');
  });

  it('a permanent error (template gone) fails at once, no retries, and goes to the DLQ', async () => {
    const { body } = await t.sendNotification(apiKey, request());
    const { email } = await t.route(apiKey, body.id);
    const rename = (from, to) =>
      pool.query(
        `UPDATE templates SET name = $3 WHERE tenant_id = $1 AND name = $2 AND channel = 'email'`,
        [tenant.id, from, to],
      );
    await rename('order_confirmed', 'renamed');
    try {
      // Attempt 1 of 5, yet final: retrying can't bring a template back.
      await expect(processDelivery(email.id, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(
        /no longer exists/,
      );
    } finally {
      await rename('renamed', 'order_confirmed');
    }

    const after = (await get(body.id)).body;
    expect(after.status).toBe('failed');
    expect(after.deliveries[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      lastError: 'email template "order_confirmed" no longer exists',
    });
    const dead = await getQueue(DEAD_LETTER_QUEUE).getJob(email.id);
    expect(dead.data).toMatchObject({ channel: 'email', deliveryId: email.id, attempts: 1, permanent: true });
  });
});
