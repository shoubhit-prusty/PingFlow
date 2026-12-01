import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestApp } from './helpers.js';
import { pool } from '../src/db/pool.js';

describe('API key auth (X-API-Key)', () => {
  let t;
  let tenant;
  let apiKey;

  beforeAll(async () => {
    t = await setupTestApp();
    ({ tenant, apiKey } = await t.newTenant('Auth Test Tenant'));
  });

  afterAll(() => t.close());

  it('accepts a valid key and sets request.tenant', async () => {
    const res = await t.http().get('/v1/me').set('X-API-Key', apiKey);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: tenant.id,
      name: 'Auth Test Tenant',
      apiKeyPrefix: apiKey.slice(0, 9),
    });
  });

  it('rejects an invalid key with 401', async () => {
    // Right shape, wrong key: forces a real database lookup.
    const res = await t.http().get('/v1/me').set('X-API-Key', 'pf_not-a-real-key');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized', message: 'Invalid API key' });
  });

  it('rejects a missing key with 401', async () => {
    const res = await t.http().get('/v1/me');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized', message: 'Missing X-API-Key header' });
  });

  it('rejects a revoked key with 401', async () => {
    const { tenant: revoked, apiKey: revokedKey } = await t.newTenant('Revoked Tenant');
    await pool.query('UPDATE tenants SET revoked_at = now() WHERE id = $1', [revoked.id]);

    const res = await t.http().get('/v1/me').set('X-API-Key', revokedKey);

    expect(res.status).toBe(401);
  });

  it('stores only a hash, never the plaintext key', async () => {
    const { rows } = await pool.query('SELECT api_key_hash FROM tenants WHERE id = $1', [tenant.id]);

    expect(rows[0].api_key_hash).not.toContain(apiKey);
    expect(rows[0].api_key_hash).toMatch(/^[0-9a-f]{64}$/); // SHA-256 hex
  });

  it('leaves /health public', async () => {
    const res = await t.http().get('/health');
    expect(res.status).toBe(200);
  });
});
