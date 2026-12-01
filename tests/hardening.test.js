import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestApp, uniquePhone, waitFor } from './helpers.js';
import { processDelivery } from '../src/workers/processDelivery.js';
import { createDeliveryWorkers, closeWorkers } from '../src/workers/createWorkers.js';
import { getQueue } from '../src/queue/queues.js';
import { relayOnce } from '../src/workers/outboxRelay.js';
import { providers } from '../src/services/providers/index.js';

let t;
let apiKey;

beforeAll(async () => {
  t = await setupTestApp();
  ({ apiKey } = await t.newTenantWithTemplate('Hardening Tenant'));
  await t.http().post('/v1/templates').set('X-API-Key', apiKey).send({
    name: 'likes',
    channel: 'in_app',
    subject: 'New likes',
    body: 'You have {{digestCount}} new likes, latest from {{name}}',
  });
});
afterAll(() => t.close());

describe('digest window', () => {
  const like = (userId, name, extra = {}, idempotencyKey = undefined) =>
    t.sendNotification(
      apiKey,
      {
        user: { id: userId },
        channels: ['in_app'],
        template: 'likes',
        category: 'social',
        data: { name },
        digestWindowSec: 60,
        ...extra,
      },
      idempotencyKey,
    );

  it('combines repeated notifications into one, sent when the window closes', async () => {
    const first = await like('digest-user', 'Ravi');
    const second = await like('digest-user', 'Meera');
    const third = await like('digest-user', 'Kiran');

    expect(first.body).toEqual({ id: expect.any(String), status: 'pending' });
    expect(second.body).toEqual({ id: expect.any(String), status: 'digested', digestedInto: first.body.id });
    expect(third.body.digestedInto).toBe(first.body.id);

    // The leader's route job waits for the window (60s + grace)...
    while ((await relayOnce()) > 0);
    const job = await getQueue('route-default').getJob(first.body.id);
    expect(await job.getState()).toBe('delayed');
    expect(job.opts.delay).toBeGreaterThan(59_000);

    // ...members never get routed on their own.
    expect(await getQueue('route-default').getJob(second.body.id)).toBeUndefined();

    // When the window closes: one delivery, with the combined count.
    const { in_app } = await t.route(apiKey, first.body.id);
    await processDelivery(in_app.id);

    const inbox = await t.http().get('/v1/users/digest-user/inbox').set('X-API-Key', apiKey);
    expect(inbox.body.data).toHaveLength(1);
    expect(inbox.body.data[0].body).toBe('You have 3 new likes, latest from Ravi');

    const leader = await t.getNotification(apiKey, first.body.id);
    expect(leader).toMatchObject({ status: 'completed', digestCount: 3 });
    const member = await t.getNotification(apiKey, second.body.id);
    expect(member).toMatchObject({ status: 'digested', digestedInto: first.body.id, deliveries: [] });
  });

  it('keeps different categories (and users) apart', async () => {
    const a = await like('cat-user', 'A');
    const b = await like('cat-user', 'B', { category: 'comments' });
    const c = await like('other-user', 'C');
    expect([a.body.status, b.body.status, c.body.status]).toEqual(['pending', 'pending', 'pending']);
  });

  it('never digests critical notifications', async () => {
    const res = await like('otp-user', 'x', { priority: 'critical' });
    expect(res.status).toBe(400);
    expect(res.body.details[0].message).toBe('critical notifications are never digested');
  });

  it('a retried member request gets the same "digested" answer back', async () => {
    await like('replay-user', 'leader');
    const m1 = await like('replay-user', 'member', {}, 'member-retry-key');
    const m2 = await like('replay-user', 'member', {}, 'member-retry-key');

    expect(m1.body.status).toBe('digested');
    expect(m2.body).toEqual(m1.body);
    expect(m2.headers['idempotent-replayed']).toBe('true');
  });
});

describe('metrics endpoint', () => {
  it('exposes queue depth, WebSocket, HTTP and default process metrics', async () => {
    await t.http().get('/health');
    const res = await t.http().get('/metrics');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    for (const name of [
      'pingflow_queue_jobs{queue="route-default",state="waiting"}',
      'pingflow_websocket_connections',
      'pingflow_http_request_duration_seconds_bucket',
      'pingflow_process_cpu_seconds_total',
    ]) {
      expect(res.text).toContain(name);
    }
  });
});

describe('graceful shutdown', () => {
  it('closing a worker waits for the job in progress to finish', async () => {
    // A slow provider: the send takes 600ms.
    await providers.sms.setMode({ mode: 'slow', delayMs: 600 });
    const { body } = await t.sendNotification(apiKey, {
      user: { id: 'shutdown-user', phone: uniquePhone() },
      channels: ['sms'],
      template: 'order_confirmed',
      data: { name: 'Asha', orderId: 'GS-1' },
    });
    const { sms } = await t.route(apiKey, body.id);
    const workers = createDeliveryWorkers({ channels: ['sms'], concurrency: 1 });

    const job = await getQueue('sms-default').getJob(sms.id);
    await waitFor(async () => (await job.getState()) === 'active');

    // "SIGTERM" arrives mid-send.
    await closeWorkers(workers);

    // close() returned only after the in-flight send finished and was recorded.
    const n = await t.getNotification(apiKey, body.id);
    expect(n.deliveries[0]).toMatchObject({ status: 'sent', provider: 'mock-sms' });
    await providers.sms.resetMode();
  });
});
