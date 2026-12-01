import { pool } from './pool.js';

export async function insertTenant({ name, apiKeyHash, apiKeyPrefix }) {
  const { rows } = await pool.query(
    `INSERT INTO tenants (name, api_key_hash, api_key_prefix)
     VALUES ($1, $2, $3)
     RETURNING id, name, api_key_prefix, created_at`,
    [name, apiKeyHash, apiKeyPrefix],
  );
  return rows[0];
}

// Uses tenants_api_key_hash_idx. Revoked keys are treated as unknown.
export async function findActiveTenantByKeyHash(apiKeyHash) {
  const { rows } = await pool.query(
    `SELECT id, name, api_key_prefix, rate_limit_per_sec, rate_limit_burst
       FROM tenants
      WHERE api_key_hash = $1
        AND revoked_at IS NULL`,
    [apiKeyHash],
  );
  return rows[0] ?? null;
}

export async function deleteTenant(id) {
  await pool.query('DELETE FROM tenants WHERE id = $1', [id]);
}
