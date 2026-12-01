import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { setupTestApp, uniqueEmail, mailhogMessagesTo, waitFor } from './helpers.js';
import { backoffDelay } from '../src/utils/backoff.js';
import { relayOnce } from '../src/workers/outboxRelay.js';
import { processEmailDelivery } from '../src/workers/processEmail.js';
import { createEmailWorker } from '../src/workers/createEmailWorker.js';
import { emailDeadLetterQueue } from '../src/queue/queues.js';
import { setMockMode, resetMockMode } from '../src/services/providers/mockEmail.js';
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

describe('Retries, DLQ, idempotent worker, mock provider', () => {
  let t;
  let apiKey;

  beforeAll(async () => {
    t = await setupTestApp();
    ({ apiKey } = await t.newTenantWithTemplate('Reliability Tenant'));
  });

  afterEach(() => resetMockMode());
  afterAll(() => t.close());

  // Create a notification and return its delivery id and recipient.
  async function newDelivery() {
    const to = uniqueEmail();
    const { body } = await t.sendNotification(apiKey, {
      user: { id: 'cust_r', email: to },
      template: 'order_confirmed',
      data: { name: 'Asha', orderId: 'QB-7' },
    });
    return { notificationId: body.id, deliveryId: await t.deliveryIdOf(apiKey, body.id), to };
  }

  const getNotification = (id) =>
    t.http().get(`/v1/notifications/${id}`).set('X-API-Key', apiKey).then((r) => r.body);

  it('worker is idempotent: the same job twice sends ONE email', async () => {
    const { notificationId, deliveryId, to } = await newDelivery();

    expect(await processEmailDelivery(deliveryId)).toEqual({ outcome: 'sent' });
    expect(await processEmailDelivery(deliveryId)).toEqual({ outcome: 'skipped' });

    expect(await mailhogMessagesTo(to)).toHaveLength(1);
    expect((await getNotification(notificationId)).deliveries[0].attempts).toBe(1);
  });

  it('status updates are guarded: marking sent twice counts one attempt', async () => {
    const { notificationId, deliveryId } = await newDelivery();

    await markDeliverySent(deliveryId, 'mock-email');
    await markDeliverySent(deliveryId, 'mock-email');

    expect((await getNotification(notificationId)).deliveries[0]).toMatchObject({
      status: 'sent',
      attempts: 1,
    });
  });

  it('a temporary failure is recorded and the retry succeeds', async () => {
    const { notificationId, deliveryId, to } = await newDelivery();

    await setMockMode({ mode: 'fail' });
    await expect(processEmailDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(
      /mode=fail/,
    );
    let n = await getNotification(notificationId);
    expect(n.status).toBe('pending'); // still being retried, not failed
    expect(n.deliveries[0]).toMatchObject({ status: 'queued', attempts: 1, lastError: expect.stringMatching(/503/) });

    await setMockMode({ mode: 'normal' }); // provider recovers
    expect(await processEmailDelivery(deliveryId, { attempt: 2, maxAttempts: 5 })).toEqual({ outcome: 'sent' });

    n = await getNotification(notificationId);
    expect(n.status).toBe('completed');
    expect(n.deliveries[0]).toMatchObject({ status: 'sent', attempts: 2, lastError: null });
    expect(await mailhogMessagesTo(to)).toHaveLength(1);
  });

  it('fail 100%: the real worker retries with backoff, then dead-letters it', async () => {
    await setMockMode({ mode: 'fail' });
    const { notificationId, deliveryId, to } = await newDelivery();
    await relayOnce();

    const worker = createEmailWorker({ concurrency: 1 });
    try {
      const dead = await waitFor(() => emailDeadLetterQueue.getJob(deliveryId));

      expect(dead.data).toMatchObject({
        deliveryId,
        notificationId,
        attempts: config.EMAIL_MAX_ATTEMPTS,
        permanent: false,
        error: expect.stringMatching(/mode=fail/),
      });
    } finally {
      await worker.close();
    }

    const n = await getNotification(notificationId);
    expect(n.status).toBe('failed');
    expect(n.deliveries[0]).toMatchObject({
      status: 'failed',
      attempts: config.EMAIL_MAX_ATTEMPTS,
      lastError: expect.stringMatching(/503/),
    });
    expect(await mailhogMessagesTo(to)).toHaveLength(0);
  });

  it('flaky: failRate 1 always fails, failRate 0 always sends', async () => {
    const { deliveryId } = await newDelivery();

    await setMockMode({ mode: 'flaky', failRate: 1 });
    await expect(processEmailDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(
      /mode=flaky/,
    );

    await setMockMode({ mode: 'flaky', failRate: 0 });
    expect(await processEmailDelivery(deliveryId, { attempt: 2, maxAttempts: 5 })).toEqual({ outcome: 'sent' });
  });

  it('slow: the send times out, counts as a failure, and the email is NOT sent late', async () => {
    const { notificationId, deliveryId, to } = await newDelivery();
    await setMockMode({ mode: 'slow', delayMs: 2500 }); // timeout in tests is 1500ms

    await expect(processEmailDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(
      `Provider timed out after ${config.EMAIL_SEND_TIMEOUT_MS}ms`,
    );

    await new Promise((r) => setTimeout(r, 1200)); // now past the 2500ms slow delay
    expect(await mailhogMessagesTo(to)).toHaveLength(0); // aborted, never sent
    expect((await getNotification(notificationId)).deliveries[0]).toMatchObject({
      status: 'queued',
      attempts: 1,
      lastError: expect.stringMatching(/timed out/),
    });
  });

  describe('admin endpoint', () => {
    const TOKEN = 'test-admin-token-123456';
    const admin = () => t.http();

    it('requires the admin token (401)', async () => {
      expect((await admin().get('/admin/mock-provider/email')).status).toBe(401);
      expect(
        (await admin().get('/admin/mock-provider/email').set('X-Admin-Token', 'wrong')).status,
      ).toBe(401);
    });

    it('switches modes at runtime and resets', async () => {
      const put = await admin()
        .put('/admin/mock-provider/email')
        .set('X-Admin-Token', TOKEN)
        .send({ mode: 'flaky', failRate: 0.5 });
      expect(put.status).toBe(200);
      expect(put.body).toMatchObject({ mode: 'flaky', failRate: 0.5 });

      const get = await admin().get('/admin/mock-provider/email').set('X-Admin-Token', TOKEN);
      expect(get.body.mode).toBe('flaky');

      const reset = await admin().delete('/admin/mock-provider/email').set('X-Admin-Token', TOKEN);
      expect(reset.body.mode).toBe('normal');
    });

    it('validates the mode (400)', async () => {
      const res = await admin()
        .put('/admin/mock-provider/email')
        .set('X-Admin-Token', TOKEN)
        .send({ mode: 'explode' });
      expect(res.status).toBe(400);
    });
  });
});
