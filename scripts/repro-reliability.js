// Reproduces the reliability scenarios from Part 4 against the current code:
//   1. Duplicates: the same request sent twice (a client retry).
//   2. Lost notification: the API crashes between the DB commit and the
//      queue publish.
//   3. The outbox relay crashes after publishing, before marking published.
//
// Before the Part 4 fixes, 1 produced duplicates and 2 lost the notification
// (see PROBLEMS.md). Now all three should print OK.
//
// Usage: npm run repro
// Uses a temporary tenant and its own queue prefix, and cleans up afterwards,
// so it never touches your real data or a running dev worker.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Isolated queue namespace for this script (and the children it spawns).
process.env.QUEUE_PREFIX = 'pingflow-repro';
process.env.LOG_LEVEL = 'silent';

const { buildApp } = await import('../src/app.js');
const { createTenant } = await import('../src/services/tenants.js');
const { deleteTenant } = await import('../src/db/tenants.js');
const { insertTemplate } = await import('../src/db/templates.js');
const { pool } = await import('../src/db/pool.js');
const { redis } = await import('../src/cache/redis.js');
const { getQueue, queueName, laneFor, ROUTE_STAGE, closeQueues, obliterateAllQueues } =
  await import('../src/queue/queues.js');
const { relayOnce } = await import('../src/workers/outboxRelay.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const line = () => console.log('-'.repeat(70));
// Notifications here are 'normal' priority, so they're routed via this queue.
const routeQueue = getQueue(queueName(ROUTE_STAGE, laneFor('normal')));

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

async function notificationsFor(externalUserId) {
  const { rows } = await pool.query(
    `SELECT n.id, n.status FROM notifications n JOIN users u ON u.id = n.user_id
      WHERE n.tenant_id = $1 AND u.external_id = $2`,
    [tenant.id, externalUserId],
  );
  return rows;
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
  const noKey = await notificationsFor('dup_user');
  console.log(`    => notifications in DB: ${noKey.length}`);
  console.log(noKey.length > 1 ? '    => DUPLICATE' : '    => OK: no duplicate (the key is required)');

  console.log('\n1b. Client retries WITH the same Idempotency-Key');
  const keyed = { ...order, user: { id: 'dup_user_keyed', email: 'dup2@example.com' } };
  const first = await post(keyed, 'order-123');
  const second = await post(keyed, 'order-123');
  console.log(`    attempt 1: HTTP ${first.status} ${JSON.stringify(first.body)}`);
  console.log(`    attempt 2: HTTP ${second.status} ${JSON.stringify(second.body)}`);
  console.log(
    second.body.id === first.body.id
      ? '    => OK: the retry got the ORIGINAL result back'
      : '    => PROBLEM: the retry did not get the original result',
  );

  // ---------------------------------------------------------------- 2
  line();
  console.log('SCENARIO 2: the API crashes between the DB commit and the queue publish');
  line();
  const exitCode = await runChild('crash-child.js', 'after_db_commit');
  console.log(`    child process exited with code ${exitCode}`);

  // The always-on relay process would do this on its own.
  const published = await relayOnce();
  console.log(`    outbox relay ran: published ${published} message(s)`);

  const [crashed] = await notificationsFor('crash_user');
  if (!crashed) {
    console.log('    => nothing was saved (crash happened before commit): client can safely retry');
  } else {
    const job = await routeQueue.getJob(crashed.id);
    console.log(`    notification in DB: yes (status=${crashed.status})`);
    console.log(`    route job in queue: ${job ? 'yes' : 'NO'}`);
    console.log(job ? '    => OK: it will be routed and sent' : '    => LOST');
  }

  // ---------------------------------------------------------------- 3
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

  const { rows } = await pool.query(`SELECT published_at FROM outbox WHERE payload->>'jobId' = $1`, [
    created.body.id,
  ]);
  console.log(`    outbox row published_at: ${rows[0].published_at ?? 'NULL (still unpublished)'}`);
  console.log(`    route job in queue: ${(await routeQueue.getJob(created.body.id)) ? 'yes' : 'no'}`);

  const republished = await relayOnce();
  console.log(`    relay restarted: published ${republished} message(s) AGAIN`);
  const jobs = await routeQueue.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed']);
  const copies = jobs.filter((j) => j.data.notificationId === created.body.id).length;
  console.log(`    route jobs for this notification: ${copies}`);
  console.log(
    copies === 1
      ? '    => at-least-once publish, but jobId = notificationId kept it to ONE job'
      : '    => DUPLICATE jobs',
  );
} finally {
  await deleteTenant(tenant.id);
  await pool.query(
    `DELETE FROM outbox o WHERE NOT EXISTS
       (SELECT 1 FROM notifications n WHERE n.id::text = o.payload->>'jobId')`,
  );
  await obliterateAllQueues();
  await closeQueues();
  await app.close();
  await pool.end();
  await redis.quit();
}
