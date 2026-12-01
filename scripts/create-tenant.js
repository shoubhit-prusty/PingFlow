// Create a tenant and print its API key once.
// Usage: npm run create-tenant -- "QuickBite"

import { createTenant } from '../src/services/tenants.js';
import { pool } from '../src/db/pool.js';

const name = process.argv[2]?.trim();

if (!name) {
  console.error('Usage: npm run create-tenant -- "<tenant name>"');
  process.exit(1);
}

try {
  const { tenant, apiKey } = await createTenant(name);
  console.log(`
Tenant created
  id:   ${tenant.id}
  name: ${tenant.name}

API key (shown ONCE, store it somewhere safe now):

  ${apiKey}

Only a hash of this key is stored. If it's lost, create a new one.
`);
} catch (err) {
  console.error('Failed to create tenant:', err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
