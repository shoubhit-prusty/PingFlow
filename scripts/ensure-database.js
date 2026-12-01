// Create the database named in DATABASE_URL if it doesn't exist yet.
// Used by the cluster's migrate job: the cluster gets its own database so its
// outbox relay never shares the outbox table with `npm run dev:workers`
// (see PROBLEMS.md, "Half the cluster's real-time events never arrived").
//
//   node scripts/ensure-database.js

import pg from 'pg';

const target = new URL(process.env.DATABASE_URL);
const dbName = decodeURIComponent(target.pathname.slice(1));
if (!/^[a-z0-9_]+$/i.test(dbName)) throw new Error(`Unexpected database name "${dbName}"`);

// CREATE DATABASE must run from another database: use the default 'postgres'.
const admin = new URL(target);
admin.pathname = '/postgres';

const client = new pg.Client({ connectionString: admin.toString() });
await client.connect();
try {
  const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (rowCount === 0) {
    // Identifiers can't be query parameters; the name was validated above.
    await client.query(`CREATE DATABASE "${dbName}"`);
    console.log(`Created database ${dbName}`);
  } else {
    console.log(`Database ${dbName} already exists`);
  }
} finally {
  await client.end();
}
