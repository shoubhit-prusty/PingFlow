import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestApp, uniqueEmail, mailhogMessagesTo } from './helpers.js';
import { emailQueue, emailDeadLetterQueue } from '../src/queue/queues.js';
import { relayOnce } from '../src/workers/outboxRelay.js';
import { processEmailDelivery } from '../src/workers/processEmail.js';
import { pool } from '../src/db/pool.js';

describe('Notifications API + email worker', () => {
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

  it('accepts a notification (202) and saves notification + delivery + outbox row', async () => {
    const res = await t.sendNotification(apiKey, request());

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ id: expect.any(String), status: 'pending' });
    expect(res.headers.location).toBe(`/v1/notifications/${res.body.id}`);

    const status = await get(res.body.id);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      id: res.body.id,
      status: 'pending',
      userId: 'cust_42',
      template: 'order_confirmed',
      priority: 'normal',
      deliveries: [{ channel: 'email', status: 'queued', attempts: 0 }],
    });

    const deliveryId = status.body.deliveries[0].id;
    const { rows } = await pool.query(`SELECT payload FROM outbox WHERE payload->>'jobId' = $1`, [
      deliveryId,
    ]);
    expect(rows[0].payload).toEqual({
      queue: 'email',
      jobName: 'send-email',
      jobId: deliveryId,
      data: { deliveryId },
    });
  });

  it('the relay publishes outbox rows to the email queue exactly once each', async () => {
    const { body } = await t.sendNotification(apiKey, request());
    const deliveryId = await t.deliveryIdOf(apiKey, body.id);
    expect(await emailQueue.getJob(deliveryId)).toBeUndefined(); // API doesn't touch Redis

    expect(await relayOnce()).toBeGreaterThanOrEqual(1);
    const job = await emailQueue.getJob(deliveryId);
    expect(job.data).toEqual({ deliveryId });

    const { rows } = await pool.query(
      `SELECT published_at FROM outbox WHERE payload->>'jobId' = $1`,
      [deliveryId],
    );
    expect(rows[0].published_at).not.toBeNull();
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
    const res = await t.sendNotification(apiKey, { user: { id: 'x', email: 'not-an-email' } });

    expect(res.status).toBe(400);
    const paths = res.body.details.map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['user.email', 'template']));
  });

  it("returns 404 for another tenant's notification", async () => {
    const { body } = await t.sendNotification(apiKey, request());
    const { apiKey: otherKey } = await t.newTenant('Nosy Tenant');

    expect((await get(body.id, otherKey)).status).toBe(404);
  });

  it('returns 404 for a malformed id', async () => {
    expect((await get('not-a-uuid')).status).toBe(404);
  });

  it('worker sends the email to MailHog with variables escaped, and marks it sent', async () => {
    const to = uniqueEmail('xss');
    const { body } = await t.sendNotification(
      apiKey,
      request({ user: { id: 'cust_xss', email: to }, data: { name: '<b>Evil</b>', orderId: 'QB-2002' } }),
    );
    const deliveryId = await t.deliveryIdOf(apiKey, body.id);

    expect(await processEmailDelivery(deliveryId)).toEqual({ outcome: 'sent' });

    const after = await get(body.id);
    expect(after.body.status).toBe('completed');
    expect(after.body.deliveries[0]).toMatchObject({
      status: 'sent',
      provider: 'mock-email',
      attempts: 1,
      lastError: null,
      deliveredAt: expect.any(String),
    });

    const [message] = await mailhogMessagesTo(to);
    expect(message.Content.Headers.Subject[0]).toBe('Order QB-2002 confirmed');
    expect(message.Content.Headers['Message-ID'][0]).toBe(`<${deliveryId}@pingflow.local>`);
    expect(message.Content.Body).toContain('&lt;b&gt;Evil&lt;/b&gt;');
    expect(message.Content.Body).not.toContain('<b>Evil</b>');
  });

  it('a permanent error (template gone) fails at once, no retries, and goes to the DLQ', async () => {
    const { body } = await t.sendNotification(apiKey, request());
    const deliveryId = await t.deliveryIdOf(apiKey, body.id);
    const rename = (from, to) =>
      pool.query('UPDATE templates SET name = $3 WHERE tenant_id = $1 AND name = $2', [
        tenant.id,
        from,
        to,
      ]);
    await rename('order_confirmed', 'renamed');

    try {
      // Attempt 1 of 5, yet it's final: retrying can't bring a template back.
      await expect(processEmailDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(
        /no longer exists/,
      );
    } finally {
      await rename('renamed', 'order_confirmed');
    }

    const after = await get(body.id);
    expect(after.body.status).toBe('failed');
    expect(after.body.deliveries[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      lastError: 'Template "order_confirmed" no longer exists',
    });
    const dead = await emailDeadLetterQueue.getJob(deliveryId);
    expect(dead.data).toMatchObject({ deliveryId, attempts: 1, permanent: true });
  });
});
