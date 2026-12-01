import pg from 'pg';
import { config } from '../utils/config.js';
import { logger } from '../utils/logger.js';

// One shared pool per process. Each query borrows a connection and returns it.
export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: config.PG_POOL_MAX,
  // Fail quickly if Postgres is unreachable instead of hanging a request.
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 30000,
});

// An idle client can error (e.g. Postgres restarted). Without this handler
// the error is unhandled and crashes the process.
pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected error on idle Postgres client');
});

// Run fn(client) inside BEGIN/COMMIT. Any throw rolls everything back.
// All queries in a transaction must use the SAME client, which is why fn
// receives it instead of using pool.query.
export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
