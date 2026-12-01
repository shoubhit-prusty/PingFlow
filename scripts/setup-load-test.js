// Prepares a tenant for the k6 load tests and prints its API key as JSON.
//
//   node scripts/setup-load-test.js     (load-tests/run.ps1 calls this)
//
// - Tenant "Load Test" with a rate limit high enough not to interfere
//   (the default 20/s would turn most load-test requests into 429s).
// - A fresh API key on every run (only hashes are stored, so an old key
//   can't be recovered; the previous one stops working).
// - Templates used by the scripts: lt_sms, lt_email, lt_ws (in-app).

process.env.LOG_LEVEL = 'silent';
const { pool } = await import('../src/db/pool.js');
const { redis } = await import('../src/cache/redis.js');
const { generateApiKey, hashApiKey, apiKeyDisplayPrefix } = await import('../src/utils/apiKey.js');
const { insertTemplate } = await import('../src/db/templates.js');

const NAME = 'Load Test';
const HIGH_LIMIT = 1_000_000;

try {
  const apiKey = generateApiKey();
  const { rows } = await pool.query('SELECT id FROM tenants WHERE name = $1', [NAME]);
  let tenantId = rows[0]?.id;
  if (tenantId) {
    await pool.query(
      `UPDATE tenants SET api_key_hash = $2, api_key_prefix = $3, revoked_at = NULL,
              rate_limit_per_sec = $4, rate_limit_burst = $4
        WHERE id = $1`,
      [tenantId, hashApiKey(apiKey), apiKeyDisplayPrefix(apiKey), HIGH_LIMIT],
    );
  } else {
    const created = await pool.query(
      `INSERT INTO tenants (name, api_key_hash, api_key_prefix, rate_limit_per_sec, rate_limit_burst)
       VALUES ($1, $2, $3, $4, $4) RETURNING id`,
      [NAME, hashApiKey(apiKey), apiKeyDisplayPrefix(apiKey), HIGH_LIMIT],
    );
    tenantId = created.rows[0].id;
  }

  const templates = [
    { name: 'lt_sms', channel: 'sms', body: 'Load test {{n}}' },
    { name: 'lt_email', channel: 'email', subject: 'Load test {{n}}', body: '<p>Load test {{n}}</p>' },
    // The body IS the send timestamp, so the WebSocket client can compute latency.
    { name: 'lt_ws', channel: 'in_app', subject: 'Latency probe', body: '{{sentAt}}' },
  ];
  for (const tpl of templates) {
    try {
      await insertTemplate(tenantId, tpl);
    } catch (err) {
      if (err.code !== '23505') throw err; // already exists: fine
    }
  }

  console.log(JSON.stringify({ apiKey, tenantId }));
} finally {
  await pool.end();
  await redis.quit();
}
