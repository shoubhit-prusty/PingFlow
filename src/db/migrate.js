// Minimal migration runner.
//
// - Migrations are plain .sql files in src/db/migrations, applied in filename
//   order (so name them 001_xxx.sql, 002_xxx.sql, ...).
// - Applied files are recorded in schema_migrations, so each runs exactly once.
// - Each file runs inside its own transaction: it either fully applies or not at all.
//   (Note: a few statements, like CREATE INDEX CONCURRENTLY, can't run in a
//   transaction. We'll handle that if we ever need one.)
// - A Postgres advisory lock makes sure two instances starting at the same time
//   don't both try to apply the same migration.
//
// Usage: npm run migrate

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';
import { logger } from '../utils/logger.js';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

// Any fixed number works; it just has to be the same for every instance.
const MIGRATION_LOCK_ID = 727274;

export async function migrate() {
  // Advisory locks belong to a session, so lock and migrate on ONE client.
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const { rows } = await client.query('SELECT filename FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.filename));

    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    const pending = files.filter((f) => !applied.has(f));

    if (pending.length === 0) {
      logger.info('No pending migrations');
      return [];
    }

    for (const file of pending) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        logger.info({ file }, 'Applied migration');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${err.message}`, { cause: err });
      }
    }
    return pending;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    client.release();
  }
}

// Run directly from the command line (npm run migrate), not when imported.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await migrate();
  } catch (err) {
    logger.error({ err }, 'Migration failed');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
