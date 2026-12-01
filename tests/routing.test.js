import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestApp, uniqueEmail, uniquePhone } from './helpers.js';
import { quietHoursDelayMs } from '../src/utils/quietHours.js';
import { getQueue, laneFor } from '../src/queue/queues.js';
import { relayOnce } from '../src/workers/outboxRelay.js';
import { routeNotification } from '../src/workers/processRoute.js';
import { processDelivery } from '../src/workers/processDelivery.js';
import { listSent } from '../src/services/providers/mock.js';
import { pool } from '../src/db/pool.js';

// One app (and one DB pool) for the whole file: closing it ends the pool,
// so it must happen once, after every describe block.
let t;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(() => t.close());

const MIN = 60 * 1000;
// "HH:MM" in UTC, `offsetMin` minutes from now.
const utcClock = (offsetMin) => new Date(Date.now() + offsetMin * MIN).toISOString().slice(11, 16);

describe('quietHoursDelayMs', () => {
  const at = (iso) => new Date(iso);

  it('is 0 outside the window and without quiet hours', () => {
    expect(quietHoursDelayMs(at('2026-01-01T12:00:00Z'), { timezone: 'UTC', start: '22:00', end: '08:00' })).toBe(0);
    expect(quietHoursDelayMs(at('2026-01-01T23:00:00Z'), { timezone: 'UTC', start: null, end: null })).toBe(0);
  });

  it('waits until the end of a window that crosses midnight', () => {
    const q = { timezone: 'UTC', start: '22:00', end: '08:00' };
    expect(quietHoursDelayMs(at('2026-01-01T23:00:00Z'), q)).toBe(9 * 60 * MIN);
    expect(quietHoursDelayMs(at('2026-01-02T07:30:00Z'), q)).toBe(30 * MIN);
    expect(quietHoursDelayMs(at('2026-01-02T08:00:00Z'), q)).toBe(0); // end is exclusive
  });

  it("uses the user's timezone, not the server's", () => {
    // 17:00 UTC = 22:30 in India (UTC+5:30): inside 22:00-08:00 there.
    const q = { timezone: 'Asia/Kolkata', start: '22:00', end: '08:00' };
    expect(quietHoursDelayMs(at('2026-01-01T17:00:00Z'), q)).toBe((9 * 60 + 30) * MIN);
    expect(quietHoursDelayMs(at('2026-01-01T17:00:00Z'), { ...q, timezone: 'UTC' })).toBe(0);
  });
});

describe('Preferences API', () => {
  let apiKey;

  beforeAll(async () => {
    ({ apiKey } = await t.newTenant('Prefs Tenant'));
  });

  const put = (id, body) =>
    t.http().put(`/v1/users/${id}/preferences`).set('X-API-Key', apiKey).send(body);
  const get = (id) => t.http().get(`/v1/users/${id}/preferences`).set('X-API-Key', apiKey);

  it('saves and returns preferences (creating the user if needed)', async () => {
    const body = {
      timezone: 'Asia/Kolkata',
      quietHours: { start: '22:00', end: '08:00' },
      channels: [
        { channel: 'sms', category: 'marketing', enabled: false },
        { channel: 'email', category: 'marketing', enabled: true },
      ],
    };
    const saved = await put('cust_p1', body);
    expect(saved.status).toBe(200);

    const read = await get('cust_p1');
    expect(read.body).toEqual({
      userId: 'cust_p1',
      timezone: 'Asia/Kolkata',
      quietHours: { start: '22:00', end: '08:00' },
      channels: [
        { channel: 'email', category: 'marketing', enabled: true },
        { channel: 'sms', category: 'marketing', enabled: false },
      ],
    });
    expect(saved.body).toEqual(read.body);
  });

  it('PUT replaces the whole set', async () => {
    await put('cust_p2', { channels: [{ channel: 'sms', category: 'marketing', enabled: false }] });
    await put('cust_p2', { channels: [] });

    expect((await get('cust_p2')).body).toMatchObject({ channels: [], quietHours: null, timezone: 'UTC' });
  });

  it('validates timezone, times and duplicate pairs (400)', async () => {
    const res = await put('cust_p3', {
      timezone: 'Mars/Olympus',
      quietHours: { start: '25:00', end: '08:00' },
      channels: [
        { channel: 'sms', category: 'x', enabled: false },
        { channel: 'sms', category: 'x', enabled: true },
      ],
    });
    expect(res.status).toBe(400);
    const paths = res.body.details.map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['timezone', 'quietHours.start', 'channels']));
  });

  it('404 for an unknown user', async () => {
    expect((await get('nobody')).status).toBe(404);
  });
});

describe('Router, lanes, scheduling, SMS and push', () => {
  let apiKey;

  beforeAll(async () => {
    ({ apiKey } = await t.newTenantWithTemplate('Routing Tenant'));
  });

  const data = { name: 'Asha', orderId: 'QB-9' };
  const newUser = () => ({ id: `u-${uniquePhone()}`, email: uniqueEmail(), phone: uniquePhone(), pushToken: 'tok-123' });
  const send = (overrides) =>
    t.sendNotification(apiKey, { template: 'order_confirmed', data, ...overrides }).then((r) => r.body);
  const setPrefs = (userId, body) =>
    t.http().put(`/v1/users/${userId}/preferences`).set('X-API-Key', apiKey).send(body);

  it('sends one delivery per channel: email, SMS and push', async () => {
    const user = newUser();
    const { id } = await send({ user, channels: ['email', 'sms', 'push'] });

    const d = await t.route(apiKey, id);
    expect(Object.keys(d).sort()).toEqual(['email', 'push', 'sms']);
    for (const delivery of Object.values(d)) await processDelivery(delivery.id);

    const n = await t.getNotification(apiKey, id);
    expect(n.status).toBe('completed');
    expect(n.deliveries.map((x) => [x.channel, x.status, x.provider])).toEqual([
      ['email', 'sent', 'mock-email'],
      ['push', 'sent', 'mock-push'],
      ['sms', 'sent', 'mock-sms'],
    ]);

    const sms = (await listSent('sms')).find((m) => m.messageId === d.sms.id);
    expect(sms).toMatchObject({ to: user.phone, body: 'Hi Asha, order QB-9 is on its way.' });
    const push = (await listSent('push')).find((m) => m.messageId === d.push.id);
    expect(push).toMatchObject({ to: 'tok-123', title: 'Order QB-9', body: 'On its way, Asha!' });
  });

  it('rejects a channel the user has no address for (422)', async () => {
    const res = await t.sendNotification(apiKey, {
      user: { id: 'no-phone', email: uniqueEmail() },
      channels: ['sms'],
      template: 'order_confirmed',
      data,
    });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'missing_contact', message: 'Channel "sms" needs user.phone' });
  });

  it('drops channels the user disabled for that category', async () => {
    const user = newUser();
    await setPrefs(user.id, { channels: [{ channel: 'sms', category: 'marketing', enabled: false }] });

    const { id } = await send({ user, channels: ['email', 'sms'], category: 'marketing' });
    const d = await t.route(apiKey, id);

    expect(d.sms).toMatchObject({ status: 'skipped', lastError: 'User disabled sms for category "marketing"' });
    expect(d.email.status).toBe('queued');
    expect(await getQueue('sms-default').getJob(d.sms.id)).toBeUndefined();
    expect(await getQueue('email-default').getJob(d.email.id)).toBeDefined();

    // Same user, other category: SMS is allowed.
    const other = await send({ user, channels: ['sms'], category: 'order_updates' });
    expect((await t.route(apiKey, other.id)).sms.status).toBe('queued');
  });

  it('cancels a notification when every channel is disabled', async () => {
    const user = newUser();
    await setPrefs(user.id, { channels: [{ channel: 'email', category: 'marketing', enabled: false }] });

    const { id } = await send({ user, category: 'marketing' });
    await t.route(apiKey, id);

    expect((await t.getNotification(apiKey, id)).status).toBe('cancelled');
  });

  it('holds non-critical messages until quiet hours end; critical goes now', async () => {
    const user = newUser();
    await setPrefs(user.id, { timezone: 'UTC', quietHours: { start: utcClock(-60), end: utcClock(60) } });

    const normal = await send({ user, channels: ['sms'] });
    const held = (await t.route(apiKey, normal.id)).sms;
    const holdMs = new Date(held.notBefore).getTime() - Date.now();
    expect(holdMs).toBeGreaterThan(55 * MIN);
    expect(holdMs).toBeLessThanOrEqual(61 * MIN);
    const job = await getQueue('sms-default').getJob(held.id);
    expect(await job.getState()).toBe('delayed');

    const otp = await send({ user, channels: ['sms'], priority: 'critical', category: 'otp' });
    const now = (await t.route(apiKey, otp.id)).sms;
    expect(now.notBefore).toBeNull();
    expect(await (await getQueue('sms-critical').getJob(now.id)).getState()).not.toBe('delayed');
  });

  it('routes critical work through the critical lane at every stage', async () => {
    expect([laneFor('critical'), laneFor('high'), laneFor('normal'), laneFor('bulk')]).toEqual([
      'critical',
      'default',
      'default',
      'bulk',
    ]);
    const { id } = await send({ user: newUser(), channels: ['sms'], priority: 'critical', category: 'otp' });

    const { rows } = await pool.query(`SELECT payload, priority FROM outbox WHERE payload->>'jobId' = $1`, [id]);
    expect(rows[0]).toMatchObject({ priority: 0, payload: { queue: 'route-critical' } });

    const { sms } = await t.route(apiKey, id);
    expect(await getQueue('sms-critical').getJob(sms.id)).toBeDefined();
  });

  it('the relay publishes critical outbox rows before older bulk rows', async () => {
    while ((await relayOnce()) > 0); // start from an empty outbox
    const bulk = await send({ user: newUser(), priority: 'bulk', category: 'marketing' });
    const otp = await send({ user: newUser(), priority: 'critical', category: 'otp' });

    await relayOnce({ batchSize: 1 }); // room for exactly one
    expect(await getQueue('route-critical').getJob(otp.id)).toBeDefined();
    expect(await getQueue('route-bulk').getJob(bulk.id)).toBeUndefined();
  });

  it('scheduledAt becomes a delayed route job', async () => {
    while ((await relayOnce()) > 0);
    const scheduledAt = new Date(Date.now() + 10 * MIN).toISOString();
    const { id } = await send({ user: newUser(), scheduledAt });

    await relayOnce();
    const job = await getQueue('route-default').getJob(id);
    expect(await job.getState()).toBe('delayed');
    expect(job.opts.delay).toBeGreaterThan(9 * MIN);
    expect(job.opts.delay).toBeLessThanOrEqual(10 * MIN);
    const stored = (await t.getNotification(apiKey, id)).scheduledAt;
    expect(new Date(stored).getTime()).toBe(new Date(scheduledAt).getTime());
  });

  it('rejects a schedule more than 30 days ahead (400)', async () => {
    const res = await t.sendNotification(apiKey, {
      user: newUser(),
      template: 'order_confirmed',
      data,
      scheduledAt: new Date(Date.now() + 31 * 24 * 60 * MIN).toISOString(),
    });
    expect(res.status).toBe(400);
  });

  it('routing twice is harmless (idempotent router)', async () => {
    const { id } = await send({ user: newUser(), channels: ['email', 'sms'] });
    await routeNotification(id);
    await routeNotification(id);

    const n = await t.getNotification(apiKey, id);
    expect(n.deliveries).toHaveLength(2);
    const jobs = await getQueue('sms-default').getJobs(['waiting', 'delayed']);
    expect(jobs.filter((j) => j.data.deliveryId === n.deliveries.find((d) => d.channel === 'sms').id)).toHaveLength(1);
  });
});
