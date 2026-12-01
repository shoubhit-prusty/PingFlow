import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestApp, uniqueEmail } from './helpers.js';
import { pool } from '../src/db/pool.js';
import { redis } from '../src/cache/redis.js';

describe('Idempotency-Key', () => {
  let t;
  let tenant;
  let apiKey;

  const body = (overrides = {}) => ({
    user: { id: 'cust_1', email: 'cust1@example.com' },
    template: 'order_confirmed',
    data: { name: 'Asha', orderId: 'QB-1' },
    ...overrides,
  });

  async function rowsFor(key, tenantId = tenant.id) {
    const { rows } = await pool.query(
      `SELECT n.id,
              (SELECT count(*)::int FROM outbox o
                 JOIN deliveries d ON d.id::text = o.payload->>'jobId'
                WHERE d.notification_id = n.id) AS outbox_rows
         FROM notifications n
        WHERE n.tenant_id = $1 AND n.idempotency_key = $2`,
      [tenantId, key],
    );
    return rows;
  }

  beforeAll(async () => {
    t = await setupTestApp();
    ({ tenant, apiKey } = await t.newTenantWithTemplate('Idempotency Tenant'));
  });

  afterAll(() => t.close());

  it('requires the header (400)', async () => {
    const res = await t
      .http()
      .post('/v1/notifications')
      .set('X-API-Key', apiKey)
      .send(body());

    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([
      { path: 'idempotency-key', message: 'Idempotency-Key header is required' },
    ]);
  });

  it('a retry returns the original response and creates nothing new', async () => {
    const first = await t.sendNotification(apiKey, body(), 'key-retry');
    const second = await t.sendNotification(apiKey, body(), 'key-retry');

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.body).toEqual(first.body);
    expect(first.headers['idempotent-replayed']).toBe('false');
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(await rowsFor('key-retry')).toEqual([{ id: first.body.id, outbox_rows: 1 }]);
  });

  it('treats JSON key order as the same request', async () => {
    const first = await t.sendNotification(apiKey, body(), 'key-order');
    const reordered = {
      data: { orderId: 'QB-1', name: 'Asha' },
      template: 'order_confirmed',
      user: { email: 'cust1@example.com', id: 'cust_1' },
    };
    const second = await t.sendNotification(apiKey, reordered, 'key-order');

    expect(second.status).toBe(202);
    expect(second.body.id).toBe(first.body.id);
  });

  it('rejects the same key with a different body (422)', async () => {
    await t.sendNotification(apiKey, body(), 'key-reused');
    const res = await t.sendNotification(apiKey, body({ data: { name: 'Bob', orderId: 'QB-9' } }), 'key-reused');

    expect(res.status).toBe(422);
    expect(res.body.error).toBe('idempotency_key_reused');
    expect(await rowsFor('key-reused')).toHaveLength(1);
  });

  it('still deduplicates when Redis has lost the key (database is the guarantee)', async () => {
    const first = await t.sendNotification(apiKey, body(), 'key-db-fallback');
    await redis.del(`idem:${tenant.id}:key-db-fallback`); // expired / evicted / Redis restarted

    const second = await t.sendNotification(apiKey, body(), 'key-db-fallback');

    expect(second.status).toBe(202);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(await rowsFor('key-db-fallback')).toHaveLength(1);
  });

  it('10 simultaneous identical requests create exactly one notification', async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => t.sendNotification(apiKey, body(), 'key-burst')),
    );

    // Each one either got the notification (202) or was told the first
    // request is still running (409). Never a second notification.
    for (const r of responses) expect([202, 409]).toContain(r.status);
    const ids = new Set(responses.filter((r) => r.status === 202).map((r) => r.body.id));
    expect(ids.size).toBe(1);
    expect(await rowsFor('key-burst')).toHaveLength(1);
  });

  it('a failed request does not use up the key', async () => {
    const failed = await t.sendNotification(apiKey, body({ template: 'missing' }), 'key-after-error');
    expect(failed.status).toBe(422);

    const fixed = await t.sendNotification(apiKey, body(), 'key-after-error');
    expect(fixed.status).toBe(202);
  });

  it('keys are scoped per tenant', async () => {
    const { tenant: other, apiKey: otherKey } = await t.newTenantWithTemplate('Other Tenant');
    const a = await t.sendNotification(apiKey, body({ user: { id: 'u', email: uniqueEmail() } }), 'shared-key');
    const b = await t.sendNotification(otherKey, body({ user: { id: 'u', email: uniqueEmail() } }), 'shared-key');

    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(a.body.id).not.toBe(b.body.id);
    expect(await rowsFor('shared-key', other.id)).toHaveLength(1);
  });
});
