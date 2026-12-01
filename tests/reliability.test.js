import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { setupTestApp, uniqueEmail, mailhogMessagesTo, waitFor } from './helpers.js';
import { backoffDelay } from '../src/utils/backoff.js';
import { processDelivery } from '../src/workers/processDelivery.js';
import { createDeliveryWorkers, closeWorkers } from '../src/workers/createWorkers.js';
import { getQueue, DEAD_LETTER_QUEUE } from '../src/queue/queues.js';
import { providers, resetAllMockModes } from '../src/services/providers/index.js';
import { resetBreakers } from '../src/services/providers/breakers.js';
import { markDeliverySent } from '../src/db/notifications.js';
import { config } from '../src/utils/config.js';

describe('backoffDelay (exponential + equal jitter)', () => {
  const opts = { baseMs: 1000, maxMs: 30000 };

  it('doubles each attempt, staying between half and the full delay', () => {
    const low = (n) => backoffDelay(n, { ...opts, random: () => 0 });
    const high = (n) => backoffDelay(n, { ...opts, random: () => 1 });

    expect([1, 2, 3, 4].map(low)).toEqual([500, 1000, 2000, 4000]);
    expect([1, 2, 3, 4].map(high)).toEqual([1000, 2000, 4000, 8000]);
  });

  it('is capped at maxMs', () => {
    expect(backoffDelay(20, { ...opts, random: () => 1 })).toBe(30000);
  });

  it('spreads simultaneous retries out (jitter)', () => {
    const delays = new Set(Array.from({ length: 50 }, () => backoffDelay(3, opts)));
    expect(delays.size).toBeGreaterThan(10);
  });
});

describe('Retries, DLQ, idempotent worker, mock providers', () => {
  let t;
  let apiKey;
  const email = providers.email;

  beforeAll(async () => {
    t = await setupTestApp();
    ({ apiKey } = await t.newTenantWithTemplate('Reliability Tenant'));
  });

  // Breakers live in process memory: start every test with closed circuits.
  afterEach(async () => {
    await resetAllMockModes();
    resetBreakers();
  });
  afterAll(() => t.close());

  // Create + route an email notification; return ids and the recipient.
  async function newDelivery() {
    const to = uniqueEmail();
    const { body } = await t.sendNotification(apiKey, {
      user: { id: 'cust_r', email: to },
      template: 'order_confirmed',
      data: { name: 'Asha', orderId: 'QB-7' },
    });
    const { email: delivery } = await t.route(apiKey, body.id);
    return { notificationId: body.id, deliveryId: delivery.id, to };
  }

  const deliveryOf = async (id) => (await t.getNotification(apiKey, id)).deliveries[0];

  it('worker is idempotent: the same job twice sends ONE email', async () => {
    const { notificationId, deliveryId, to } = await newDelivery();

    expect(await processDelivery(deliveryId)).toMatchObject({ outcome: 'sent' });
    expect(await processDelivery(deliveryId)).toEqual({ outcome: 'skipped' });

    expect(await mailhogMessagesTo(to)).toHaveLength(1);
    expect((await deliveryOf(notificationId)).attempts).toBe(1);
  });

  it('status updates are guarded: marking sent twice counts one attempt', async () => {
    const { notificationId, deliveryId } = await newDelivery();

    await markDeliverySent(deliveryId, 'mock-email');
    await markDeliverySent(deliveryId, 'mock-email');

    expect(await deliveryOf(notificationId)).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('a temporary failure is recorded and the retry succeeds', async () => {
    const { notificationId, deliveryId, to } = await newDelivery();

    await email.setMode({ mode: 'fail' });
    await expect(processDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(
      /mode=fail/,
    );
    let n = await t.getNotification(apiKey, notificationId);
    expect(n.status).toBe('processing'); // still being retried, not failed
    expect(n.deliveries[0]).toMatchObject({
      status: 'queued',
      attempts: 1,
      lastError: expect.stringMatching(/503/),
    });

    await email.setMode({ mode: 'normal' }); // provider recovers
    expect(await processDelivery(deliveryId, { attempt: 2, maxAttempts: 5 })).toMatchObject({
      outcome: 'sent',
    });

    n = await t.getNotification(apiKey, notificationId);
    expect(n.status).toBe('completed');
    expect(n.deliveries[0]).toMatchObject({ status: 'sent', attempts: 2, lastError: null });
    expect(await mailhogMessagesTo(to)).toHaveLength(1);
  });

  it('primary AND backup down: the real worker retries with backoff, then dead-letters it', async () => {
    // With only the primary down, the circuit breaker would fail over to the
    // backup (see circuit-breaker.test.js). Take both down.
    await email.setMode({ mode: 'fail' });
    await providers.email_backup.setMode({ mode: 'fail' });
    const { notificationId, deliveryId, to } = await newDelivery(); // router queued the job

    const workers = createDeliveryWorkers({ channels: ['email'], concurrency: 1 });
    try {
      const dead = await waitFor(() => getQueue(DEAD_LETTER_QUEUE).getJob(deliveryId));
      expect(dead.data).toMatchObject({
        channel: 'email',
        deliveryId,
        notificationId,
        attempts: config.DELIVERY_MAX_ATTEMPTS,
        permanent: false,
        error: expect.stringMatching(/mode=fail/),
      });
    } finally {
      await closeWorkers(workers);
    }

    const n = await t.getNotification(apiKey, notificationId);
    expect(n.status).toBe('failed');
    expect(n.deliveries[0]).toMatchObject({
      status: 'failed',
      attempts: config.DELIVERY_MAX_ATTEMPTS,
      lastError: expect.stringMatching(/503/),
    });
    expect(await mailhogMessagesTo(to)).toHaveLength(0);
  });

  it('flaky: failRate 1 always fails, failRate 0 always sends', async () => {
    const { deliveryId } = await newDelivery();

    await email.setMode({ mode: 'flaky', failRate: 1 });
    await expect(processDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(
      /mode=flaky/,
    );

    await email.setMode({ mode: 'flaky', failRate: 0 });
    expect(await processDelivery(deliveryId, { attempt: 2, maxAttempts: 5 })).toMatchObject({
      outcome: 'sent',
    });
  });

  it('slow: the send times out, counts as a failure, and is NOT sent late', async () => {
    const { notificationId, deliveryId, to } = await newDelivery();
    await email.setMode({ mode: 'slow', delayMs: 2500 }); // timeout in tests is 1500ms

    await expect(processDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(
      `mock-email timed out after ${config.PROVIDER_TIMEOUT_MS}ms`,
    );

    await new Promise((r) => setTimeout(r, 1200)); // now past the 2500ms slow delay
    expect(await mailhogMessagesTo(to)).toHaveLength(0); // aborted, never sent
    expect(await deliveryOf(notificationId)).toMatchObject({
      status: 'queued',
      attempts: 1,
      lastError: expect.stringMatching(/timed out/),
    });
  });

  describe('admin endpoint', () => {
    const TOKEN = 'test-admin-token-123456';

    it('requires the admin token (401)', async () => {
      expect((await t.http().get('/admin/mock-provider/email')).status).toBe(401);
      expect(
        (await t.http().get('/admin/mock-provider/email').set('X-Admin-Token', 'wrong')).status,
      ).toBe(401);
    });

    it('switches a channel at runtime and resets it', async () => {
      const put = await t
        .http()
        .put('/admin/mock-provider/sms')
        .set('X-Admin-Token', TOKEN)
        .send({ mode: 'flaky', failRate: 0.5 });
      expect(put.status).toBe(200);
      expect(put.body).toMatchObject({ mode: 'flaky', failRate: 0.5 });

      expect((await providers.sms.getMode()).mode).toBe('flaky');
      expect((await providers.email.getMode()).mode).toBe('normal'); // channels independent

      const reset = await t.http().delete('/admin/mock-provider/sms').set('X-Admin-Token', TOKEN);
      expect(reset.body.mode).toBe('normal');
    });

    it('validates the channel and mode (400)', async () => {
      const badMode = await t
        .http()
        .put('/admin/mock-provider/email')
        .set('X-Admin-Token', TOKEN)
        .send({ mode: 'explode' });
      expect(badMode.status).toBe(400);

      const badChannel = await t
        .http()
        .get('/admin/mock-provider/fax')
        .set('X-Admin-Token', TOKEN);
      expect(badChannel.status).toBe(400);
    });
  });
});
