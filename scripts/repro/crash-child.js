// Child process for the crash scenario. It sends one notification through the
// real app code. The parent starts it with FAULT_CRASH_POINT=after_db_commit,
// so it dies right after Postgres commits and before anything else happens.
//
// Usage (by repro-reliability.js only): node scripts/repro/crash-child.js <apiKey>

import { buildApp } from '../../src/app.js';

const apiKey = process.argv[2];
const app = buildApp();
await app.ready();

const res = await app.inject({
  method: 'POST',
  url: '/v1/notifications',
  headers: { 'x-api-key': apiKey, 'idempotency-key': 'crash-demo-1' },
  payload: {
    user: { id: 'crash_user', email: 'crash@example.com' },
    template: 'repro',
    data: { name: 'Crash' },
  },
});

// Only reached if no crash happened.
console.log(`[child] got HTTP ${res.statusCode}: ${res.body}`);
process.exit(0);
