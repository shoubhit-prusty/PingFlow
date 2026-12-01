// Reproduces the two reliability problems:
//   1. Duplicates: the same request sent twice (a client retry).
//   2. Lost notification: the process crashes between the DB commit and the
//      queue publish.
//
// Usage: npm run repro
// Uses a temporary tenant and its own queue prefix, and cleans up afterwards,
// so it never touches your real data or a running dev worker.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Isolated queue namespace for this script (and the child it spawns).
process.env.QUEUE_PREFIX = 'pingflow-repro';
process.env.LOG_LEVEL = 'silent';

const { buildApp } = await import('../src/app.js');
const { createTenant } = await import('../src/services/tenants.js');
const { deleteTenant } = await import('../src/db/tenants.js');
const { insertTemplate } = await import('../src/db/templates.js');
const { pool } = await import('../src/db/pool.js');
const { redis } = await import('../src/cache/redis.js');
const { emailQueue } = await import('../src/queue/queues.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const line = () => console.log('-'.repeat(70));

const { tenant, apiKey } = await createTenant('Reliability Repro');
await insertTemplate(tenant.id, {
  name: 'repro',
  channel: 'email',
  subject: 'Hello {{name}}',
  body: '<p>Hello {{name}}</p>',
});

const app = buildApp();
await app.ready();

async function post(body, idempotencyKey) {
  const headers = { 'x-api-key': apiKey };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const res = await app.inject({ method: 'POST', url: '/v1/notifications', headers, payload: body });
  return { status: res.statusCode, body: res.json() };
}

// Run a child script that crashes at `crashPoint`. Resolves with its exit code.
function runChild(file, crashPoint) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, 'repro', file), apiKey], {
      env: { ...process.env, FAULT_CRASH_POINT: crashPoint },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('exit', resolve);
  });
}

async function countFor(externalUserId) {
  const { rows } = await pool.query(
    `SELECT count(DISTINCT n.id)::int AS notifications, count(d.id)::int AS deliveries
       FROM notifications n
       JOIN users u ON u.id = n.user_id
       LEFT JOIN deliveries d ON d.notification_id = n.id
      WHERE n.tenant_id = $1 AND u.external_id = $2`,
    [tenant.id, externalUserId],
  );
  return rows[0];
}

try {
  // ---------------------------------------------------------------- 1
  line();
  console.log('SCENARIO 1: the same request is sent twice (client retry)');
  line();
  const order = {
    user: { id: 'dup_user', email: 'dup@example.com' },
    template: 'repro',
    data: { name: 'Asha' },
  };

  console.log('1a. Client retries WITHOUT an Idempotency-Key');
  for (const attempt of [1, 2]) {
    const r = await post(order);
    console.log(`    attempt ${attempt}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  }
  const noKey = await countFor('dup_user');
  console.log(`    => notifications in DB: ${noKey.notifications}, emails queued: ${noKey.deliveries}`);
  console.log(noKey.notifications > 1 ? '    => DUPLICATE: the user gets the same email twice' : '    => OK: no duplicate');

  console.log('\n1b. Client retries WITH the same Idempotency-Key');
  const keyed = { ...order, user: { id: 'dup_user_keyed', email: 'dup2@example.com' } };
  const first = await post(keyed, 'order-123');
  const second = await post(keyed, 'order-123');
  console.log(`    attempt 1: HTTP ${first.status} ${JSON.stringify(first.body)}`);
  console.log(`    attempt 2: HTTP ${second.status} ${JSON.stringify(second.body)}`);
  if (second.status === first.status && second.body.id === first.body.id) {
    console.log('    => OK: the retry got the ORIGINAL result back');
  } else {
    console.log("    => PROBLEM: the retry didn't get the original result, so the client");
    console.log("       can't tell whether the first request worked or what its id was");
  }

  // ---------------------------------------------------------------- 2
  line();
  console.log('SCENARIO 2: crash between the DB commit and the queue publish');
  line();
  const exitCode = await runChild('crash-child.js', 'after_db_commit');
  console.log(`    child process exited with code ${exitCode}`);

  // If an outbox relay exists, give it a chance to run, exactly like the
  // always-on relay process would in production.
  let relayRan = false;
  try {
    const { relayOnce } = await import('../src/workers/outboxRelay.js');
    const published = await relayOnce();
    relayRan = true;
    console.log(`    outbox relay ran: published ${published} message(s)`);
  } catch (err) {
    if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    console.log('    (no outbox relay exists yet)');
  }

  const { rows } = await pool.query(
    `SELECT n.id, n.status AS notification_status, d.id AS delivery_id, d.status AS delivery_status
       FROM notifications n
       JOIN users u ON u.id = n.user_id
       JOIN deliveries d ON d.notification_id = n.id
      WHERE n.tenant_id = $1 AND u.external_id = 'crash_user'`,
    [tenant.id],
  );
  if (rows.length === 0) {
    console.log('    => nothing was saved (crash happened before commit): client can safely retry');
  } else {
    const row = rows[0];
    const job = await emailQueue.getJob(row.delivery_id);
    console.log(`    notification in DB: yes (status=${row.notification_status}, delivery=${row.delivery_status})`);
    console.log(`    job in queue:       ${job ? 'yes' : 'NO'}`);
    if (job) {
      console.log('    => OK: the notification will be sent');
    } else {
      console.log('    => LOST: saved as "queued" forever, no job exists, no worker will');
      console.log('       ever send it, and nothing reports an error');
    }
  }
  if (!relayRan) console.log('');

  // ---------------------------------------------------------------- 3
  if (relayRan) {
    const { relayOnce } = await import('../src/workers/outboxRelay.js');
    line();
    console.log('SCENARIO 3: the RELAY crashes after publishing, before marking published');
    line();
    const created = await post(
      { user: { id: 'relay_user', email: 'relay@example.com' }, template: 'repro', data: { name: 'R' } },
      'relay-demo-1',
    );
    console.log(`    notification created: HTTP ${created.status}`);

    const code = await runChild('relay-crash-child.js', 'relay_after_publish');
    console.log(`    relay child exited with code ${code}`);

    const { rows } = await pool.query(
      `SELECT d.id AS delivery_id, o.published_at
         FROM notifications n
         JOIN users u ON u.id = n.user_id
         JOIN deliveries d ON d.notification_id = n.id
         JOIN outbox o ON o.payload->>'jobId' = d.id::text
        WHERE n.tenant_id = $1 AND u.external_id = 'relay_user'`,
      [tenant.id],
    );
    const deliveryId = rows[0].delivery_id;
    console.log(`    outbox row published_at: ${rows[0].published_at ?? 'NULL (still unpublished)'}`);
    console.log(`    job in queue: ${(await emailQueue.getJob(deliveryId)) ? 'yes' : 'no'}`);

    const republished = await relayOnce();
    console.log(`    relay restarted: published ${republished} message(s) AGAIN`);
    const jobs = await emailQueue.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed']);
    const copies = jobs.filter((j) => j.data.deliveryId === deliveryId).length;
    console.log(`    jobs in queue for this delivery: ${copies}`);
    console.log(
      copies === 1
        ? '    => at-least-once publish, but jobId = deliveryId kept it to ONE job'
        : '    => DUPLICATE jobs',
    );
  }
} finally {
  await deleteTenant(tenant.id);
  await emailQueue.obliterate({ force: true });
  await emailQueue.close();
  await app.close();
  await pool.end();
  await redis.quit();
}
