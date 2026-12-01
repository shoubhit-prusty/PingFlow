// OFFSET vs cursor (keyset) pagination, measured with EXPLAIN ANALYZE.
//
//   npm run bench:pagination              seed (first time) + measure
//   npm run bench:pagination -- --cleanup  remove the seeded data
//
// Seeds 500,000 inbox rows into the DEV database under a tenant named
// "Pagination Bench": one heavy user with 450,000 rows and 50 users with
// 1,000 each, so the index also holds other users' rows. The data is kept
// so you can rerun the queries yourself in psql.
//
// Both queries are exactly what an inbox API would run for one page of 20:
//   OFFSET: WHERE user_id = $1 ORDER BY seq DESC LIMIT 20 OFFSET $n
//   cursor: WHERE user_id = $1 AND seq < $cursor ORDER BY seq DESC LIMIT 20
// Each is run once to warm the cache, then 3 times; the median is reported.

process.env.LOG_LEVEL = 'silent';
const { pool } = await import('../src/db/pool.js');

const TENANT = 'Pagination Bench';
const HEAVY_ROWS = 450_000;
const LIGHT_USERS = 50;
const LIGHT_ROWS = 1_000;
const PAGE = 20;
const RUNS = 3;

const COLUMNS = 'seq, notification_id, category, title, body, read_at, created_at';
const OFFSET_SQL = `SELECT ${COLUMNS} FROM inbox WHERE user_id = $1 ORDER BY seq DESC LIMIT ${PAGE} OFFSET $2`;
const CURSOR_SQL = `SELECT ${COLUMNS} FROM inbox WHERE user_id = $1 AND seq < $2 ORDER BY seq DESC LIMIT ${PAGE}`;

try {
  if (process.argv.includes('--cleanup')) {
    await cleanup();
  } else {
    const heavyUserId = await seedIfNeeded();
    await measure(heavyUserId);
  }
} finally {
  await pool.end();
}

async function cleanup() {
  const { rowCount } = await pool.query('DELETE FROM tenants WHERE name = $1', [TENANT]);
  console.log(rowCount ? 'Removed the pagination bench tenant and its 500,000 rows.' : 'Nothing to clean up.');
}

async function seedIfNeeded() {
  const existing = await pool.query(
    `SELECT u.id FROM tenants t JOIN users u ON u.tenant_id = t.id
      WHERE t.name = $1 AND u.external_id = 'heavy-user'`,
    [TENANT],
  );
  if (existing.rows[0]) {
    console.log('Using previously seeded data (run with --cleanup to remove it).\n');
    return existing.rows[0].id;
  }

  console.log(`Seeding ${HEAVY_ROWS + LIGHT_USERS * LIGHT_ROWS} inbox rows (one-time, may take a minute)...`);
  const started = Date.now();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [tenant] } = await client.query(
      `INSERT INTO tenants (name, api_key_hash, api_key_prefix)
       VALUES ($1, md5(random()::text), 'pf_bench') RETURNING id`,
      [TENANT],
    );
    const { rows: users } = await client.query(
      `INSERT INTO users (tenant_id, external_id)
       SELECT $1, CASE WHEN g = 0 THEN 'heavy-user' ELSE 'light-user-' || g END
         FROM generate_series(0, $2) g
       RETURNING id, external_id`,
      [tenant.id, LIGHT_USERS],
    );
    const heavy = users.find((u) => u.external_id === 'heavy-user');

    // Notifications + inbox rows in one statement per user group. Each inbox
    // row needs a real notification (foreign key). ~80% marked read.
    const seed = async (userIds, perUser) =>
      client.query(
        `WITH n AS (
           INSERT INTO notifications
             (tenant_id, user_id, category, priority, channels, idempotency_key,
              template_name, data, status, created_at)
           SELECT $1, u, 'marketing', 'bulk', '{in_app}', 'seed-' || u || '-' || g,
                  'seed', '{}'::jsonb, 'completed', now() - make_interval(secs => $3 - g)
             FROM unnest($2::uuid[]) u, generate_series(1, $3) g
           RETURNING id, user_id, created_at
         )
         INSERT INTO inbox (user_id, notification_id, category, title, body, created_at, read_at)
         SELECT user_id, id, 'marketing', 'Seeded item',
                'Seeded inbox row for the pagination benchmark', created_at,
                CASE WHEN random() < 0.8 THEN created_at END
           FROM n ORDER BY created_at`,
        [tenant.id, userIds, perUser],
      );
    await seed([heavy.id], HEAVY_ROWS);
    await seed(users.filter((u) => u !== heavy).map((u) => u.id), LIGHT_ROWS);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  // Fresh statistics, so the planner sees the real table size.
  await pool.query('ANALYZE inbox');
  await pool.query('ANALYZE notifications');
  console.log(`Seeded in ${((Date.now() - started) / 1000).toFixed(1)}s.\n`);

  const { rows } = await pool.query(
    `SELECT u.id FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE t.name = $1 AND u.external_id = 'heavy-user'`,
    [TENANT],
  );
  return rows[0].id;
}

// EXPLAIN (ANALYZE, BUFFERS) a query; returns execution ms, buffers and plan.
async function explain(sql, params) {
  const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
  const result = rows[0]['QUERY PLAN'][0];
  return {
    ms: result['Execution Time'],
    buffers: result.Plan['Shared Hit Blocks'] + result.Plan['Shared Read Blocks'],
  };
}

async function textPlan(sql, params) {
  const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
  return rows.map((r) => `    ${r['QUERY PLAN']}`).join('\n');
}

async function median(sql, params) {
  await explain(sql, params); // warm-up, not counted
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await explain(sql, params));
  runs.sort((a, b) => a.ms - b.ms);
  return runs[Math.floor(RUNS / 2)];
}

async function measure(userId) {
  const { rows: [stats] } = await pool.query(
    `SELECT (SELECT count(*) FROM inbox)::int AS total,
            (SELECT count(*) FROM inbox WHERE user_id = $1)::int AS mine`,
    [userId],
  );
  console.log(`inbox table: ${stats.total.toLocaleString()} rows; heavy user: ${stats.mine.toLocaleString()} rows`);
  console.log(`Page size ${PAGE}. Median of ${RUNS} runs after 1 warm-up (warm cache).\n`);

  const depths = [0, 1_000, 100_000, stats.mine - PAGE];
  const results = [];
  for (const offset of depths) {
    // The cursor that a client would hold at this position = the seq of the
    // last item on the previous page. (Found with OFFSET here: setup only.)
    let cursor;
    if (offset === 0) {
      cursor = Number.MAX_SAFE_INTEGER;
    } else {
      const { rows } = await pool.query(
        `SELECT seq FROM inbox WHERE user_id = $1 ORDER BY seq DESC LIMIT 1 OFFSET $2`,
        [userId, offset - 1],
      );
      cursor = rows[0].seq;
    }
    const off = await median(OFFSET_SQL, [userId, offset]);
    const cur = await median(CURSOR_SQL, [userId, cursor]);
    results.push({ offset, off, cur, cursor });
  }

  const pad = (s, n) => String(s).padStart(n);
  console.log('  rows skipped    OFFSET ms  buffers  |  cursor ms  buffers  |  OFFSET / cursor');
  console.log('  ' + '-'.repeat(80));
  for (const r of results) {
    console.log(
      `  ${pad(r.offset.toLocaleString(), 12)}   ${pad(r.off.ms.toFixed(3), 9)} ${pad(r.off.buffers, 8)}  |` +
        `  ${pad(r.cur.ms.toFixed(3), 9)} ${pad(r.cur.buffers, 8)}  |  ${pad((r.off.ms / r.cur.ms).toFixed(1), 8)}x`,
    );
  }
  console.log('\n  "buffers" = 8 KB pages Postgres touched (shared hit + read).');

  const deepest = results.at(-1);
  console.log(`\nPlan, OFFSET ${deepest.offset.toLocaleString()}:`);
  console.log(await textPlan(OFFSET_SQL, [userId, deepest.offset]));
  console.log(`\nPlan, cursor at the same position (seq < ${deepest.cursor}):`);
  console.log(await textPlan(CURSOR_SQL, [userId, deepest.cursor]));
}
