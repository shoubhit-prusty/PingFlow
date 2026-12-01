// Runs once before all tests: make sure the test database exists and is
// fully migrated.

import pg from 'pg';

export default async function setup() {
  // vitest.config.js already loaded .env into this process, so DATABASE_URL
  // is still the dev database here. (`test.env` only applies inside tests.)
  const devUrl = new URL(process.env.DATABASE_URL);
  const testUrl = new URL(devUrl);
  testUrl.pathname = '/pingflow_test';

  // CREATE DATABASE can't run while connected to the database being created,
  // so connect to the dev database to create the test one.
  const admin = new pg.Client({ connectionString: devUrl.toString() });
  await admin.connect();
  const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    'pingflow_test',
  ]);
  if (rowCount === 0) {
    await admin.query('CREATE DATABASE pingflow_test');
  }
  await admin.end();

  process.env.NODE_ENV = 'test';
  process.env.LOG_LEVEL = 'warn';
  process.env.DATABASE_URL = testUrl.toString();

  // Import only after setting env, so config.js sees the test database.
  const { migrate } = await import('../src/db/migrate.js');
  const { pool } = await import('../src/db/pool.js');
  await migrate();
  await pool.end();
}
