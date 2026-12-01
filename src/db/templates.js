import { pool } from './pool.js';

const COLUMNS = 'id, name, channel, subject, body, created_at';

export async function insertTemplate(tenantId, { name, channel, subject, body }) {
  const { rows } = await pool.query(
    `INSERT INTO templates (tenant_id, name, channel, subject, body)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING ${COLUMNS}`,
    [tenantId, name, channel, subject ?? null, body],
  );
  return rows[0];
}

// Every query filters by tenant_id: a tenant can never see another's templates.
export async function listTemplates(tenantId) {
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM templates WHERE tenant_id = $1 ORDER BY name, channel`,
    [tenantId],
  );
  return rows;
}

// Uses templates_tenant_name_channel_idx.
export async function findTemplate(tenantId, name, channel) {
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM templates WHERE tenant_id = $1 AND name = $2 AND channel = $3`,
    [tenantId, name, channel],
  );
  return rows[0] ?? null;
}
