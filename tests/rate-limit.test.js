import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setupTestApp } from './helpers.js';
import { takeToken } from '../src/cache/tokenBucket.js';
import { redis } from '../src/cache/redis.js';
import { pool } from '../src/db/pool.js';
import { register } from '../src/utils/metrics.js';

describe('token bucket (Redis Lua)', () => {
  // A fresh bucket per test; time is passed explicitly, so no sleeping.
  const bucket = () => `pingflow-test:bucket:${randomUUID()}`;
  const take = (key, nowMs, opts = {}) =>
    takeToken(key, { capacity: 5, ratePerSec: 10, nowMs, ...opts });

  it('allows a burst up to capacity, then refuses', async () => {
    const key = bucket();
    const results = [];
    for (let i = 0; i < 6; i++) results.push((await take(key, 1000)).allowed);
    expect(results).toEqual([true, true, true, true, true, false]);
  });

  it('says how long to wait for the next token', async () => {
    const key = bucket();
    for (let i = 0; i < 5; i++) await take(key, 1000);
    const refused = await take(key, 1000);
    expect(refused).toMatchObject({ allowed: false, retryAfterMs: 100 }); // 10/s = 1 token per 100ms
  });

  it('refills at the configured rate', async () => {
    const key = bucket();
    for (let i = 0; i < 5; i++) await take(key, 1000);

    expect((await take(key, 1050)).allowed).toBe(false); // half a token
    expect((await take(key, 1100)).allowed).toBe(true); // one full token again
    expect((await take(key, 1100)).allowed).toBe(false);
  });

  it('never refills above capacity, however long it was idle', async () => {
    const key = bucket();
    await take(key, 1000);
    const later = await take(key, 1000 + 60 * 60 * 1000); // an hour later
    expect(later.remaining).toBe(4); // capacity 5, minus this request
  });

  it('is atomic: 50 concurrent requests on 5 tokens let exactly 5 through', async () => {
    const key = bucket();
    const results = await Promise.all(Array.from({ length: 50 }, () => take(key, 1000)));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it('buckets expire once they would be full again (no memory leak)', async () => {
    const key = bucket();
    await take(key, Date.now());
    const ttl = await redis.pttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(1500); // capacity / rate = 500ms, + 1s margin
  });
});

describe('per-tenant rate limiting on the API', () => {
  let t;

  beforeAll(async () => {
    t = await setupTestApp();
  });
  afterAll(() => t.close());

  // A tenant with its own tight limit: 3 requests burst, 1/s refill.
  async function limitedTenant(name) {
    const { tenant, apiKey } = await t.newTenant(name);
    await pool.query(
      'UPDATE tenants SET rate_limit_burst = 3, rate_limit_per_sec = 1 WHERE id = $1',
      [tenant.id],
    );
    return apiKey;
  }

  it('returns 429 with Retry-After once the bucket is empty', async () => {
    const apiKey = await limitedTenant('Limited Tenant');
    const statuses = [];
    let last;
    for (let i = 0; i < 4; i++) {
      last = await t.http().get('/v1/me').set('X-API-Key', apiKey);
      statuses.push(last.status);
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(last.body.error).toBe('rate_limited');
    expect(Number(last.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(last.headers['ratelimit-limit']).toBe('3');
    expect(last.headers['ratelimit-remaining']).toBe('0');
    expect(await register.metrics()).toMatch(/pingflow_rate_limited_requests_total \d+/);
  });

  it('limits are per tenant: one noisy tenant does not affect another', async () => {
    const noisy = await limitedTenant('Noisy Tenant');
    const quiet = await limitedTenant('Quiet Tenant');
    for (let i = 0; i < 5; i++) await t.http().get('/v1/me').set('X-API-Key', noisy);

    expect((await t.http().get('/v1/me').set('X-API-Key', quiet)).status).toBe(200);
  });

  it('does not rate limit /health', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await t.http().get('/health')).status).toBe(200);
    }
  });
});
