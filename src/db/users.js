import { pool } from './pool.js';

const USER_COLUMNS = `id, external_id, email, phone, push_token, timezone,
                      quiet_hours_start, quiet_hours_end`;

// Create the user on first sight, or update contact details that were sent.
// COALESCE keeps the stored value when a field isn't in this request, so a
// request with only an email doesn't wipe a phone number saved earlier.
// Uses users_tenant_external_idx.
export async function upsertUser(client, tenantId, { externalId, email, phone, pushToken }) {
  const { rows } = await client.query(
    `INSERT INTO users (tenant_id, external_id, email, phone, push_token)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, external_id) DO UPDATE
       SET email      = COALESCE(EXCLUDED.email, users.email),
           phone      = COALESCE(EXCLUDED.phone, users.phone),
           push_token = COALESCE(EXCLUDED.push_token, users.push_token)
     RETURNING ${USER_COLUMNS}`,
    [tenantId, externalId, email ?? null, phone ?? null, pushToken ?? null],
  );
  return rows[0];
}

export async function findUser(tenantId, externalId) {
  const { rows } = await pool.query(
    `SELECT ${USER_COLUMNS} FROM users WHERE tenant_id = $1 AND external_id = $2`,
    [tenantId, externalId],
  );
  return rows[0] ?? null;
}

export async function updateUserSchedule(client, userId, { timezone, quietStart, quietEnd }) {
  await client.query(
    `UPDATE users SET timezone = $2, quiet_hours_start = $3, quiet_hours_end = $4 WHERE id = $1`,
    [userId, timezone, quietStart, quietEnd],
  );
}

// PUT semantics: the given list becomes the user's full set of preferences.
// Delete + insert in the caller's transaction, so readers never see a
// half-replaced set.
export async function replacePreferences(client, userId, prefs) {
  await client.query('DELETE FROM preferences WHERE user_id = $1', [userId]);
  if (prefs.length === 0) return;
  // unnest() turns three arrays into rows: one INSERT for any number of prefs.
  await client.query(
    `INSERT INTO preferences (user_id, channel, category, enabled)
     SELECT $1, channel, category, enabled
       FROM unnest($2::text[], $3::text[], $4::boolean[]) AS p(channel, category, enabled)`,
    [userId, prefs.map((p) => p.channel), prefs.map((p) => p.category), prefs.map((p) => p.enabled)],
  );
}

export async function listPreferences(userId) {
  const { rows } = await pool.query(
    `SELECT channel, category, enabled FROM preferences
      WHERE user_id = $1 ORDER BY category, channel`,
    [userId],
  );
  return rows;
}

// The router's question: "for this user and category, which channels are
// switched off?" Uses the preferences primary key (user_id, channel, category).
export async function findDisabledChannels(userId, category) {
  const { rows } = await pool.query(
    `SELECT channel FROM preferences
      WHERE user_id = $1 AND category = $2 AND enabled = false`,
    [userId, category],
  );
  return new Set(rows.map((r) => r.channel));
}
