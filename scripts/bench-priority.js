// Priority benchmark: does an OTP wait behind a marketing blast?
//
//   npm run bench:priority
//
// Runs the SAME scenario twice, in a fresh child process each time:
//   1. PRIORITY_LANES=false  one shared FIFO queue per stage
//   2. PRIORITY_LANES=true   critical / default / bulk lanes at every stage
//
// Scenario: submit 5,000 bulk marketing SMS, then 1 critical OTP SMS, through
// the real pipeline (createNotification -> outbox -> relay -> router ->
// SMS worker -> mock provider). Measure the OTP's latency from created_at to
// delivered_at (both from the Postgres clock).
//
// Settings are identical in both runs except PRIORITY_LANES. Uses its own
// queue prefix and a temporary tenant, and cleans up after itself.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const BULK_COUNT = Number(process.env.BENCH_BULK ?? 5000);
const SETTINGS = {
  QUEUE_PREFIX: 'pingflow-bench',
  LOG_LEVEL: 'silent',
  MOCK_PROVIDER_MODE: 'normal',
  MOCK_SMS_LATENCY_MS: process.env.BENCH_SMS_LATENCY_MS ?? '20',
  WORKER_CONCURRENCY: '5',
  PG_POOL_MAX: '20',
};

if (process.env.BENCH_CHILD) {
  await runScenario();
} else {
  await runBoth();
}

// ---------------------------------------------------------------- parent

async function runBoth() {
  console.log(`Priority benchmark: ${BULK_COUNT} bulk SMS, then 1 critical OTP SMS`);
  console.log(
    `Settings: SMS latency ${SETTINGS.MOCK_SMS_LATENCY_MS}ms, ` +
      `concurrency ${SETTINGS.WORKER_CONCURRENCY} per queue, same machine, single run each\n`,
  );
  const results = [];
  for (const lanes of ['false', 'true']) {
    console.log(`Running with PRIORITY_LANES=${lanes} ...`);
    results.push(await runChild(lanes));
  }

  console.log('\n' + '-'.repeat(78));
  console.log(
    pad('Mode', 37) + pad('OTP latency', 14) + pad('Bulk sent before OTP', 22) + 'Submit time',
  );
  console.log('-'.repeat(78));
  for (const r of results) {
    console.log(
      pad(r.lanes ? 'WITH lanes (critical/default/bulk)' : 'WITHOUT lanes (one shared queue)', 37) +
        pad(`${r.otpLatencyMs} ms`, 14) +
        pad(`${r.bulkSentBeforeOtp} of ${r.bulkCount}`, 22) +
        `${r.submitMs} ms`,
    );
  }
  console.log('-'.repeat(78));
  console.log('OTP latency = OTP delivered_at - OTP created_at (Postgres clock).');
  console.log('Bulk backlog when the OTP was submitted:');
  for (const r of results) {
    console.log(`  ${r.lanes ? 'with lanes   ' : 'without lanes'}: ${r.backlogAtOtp} bulk notifications not yet sent`);
  }
}

function runChild(lanes) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, ...SETTINGS, PRIORITY_LANES: lanes, BENCH_CHILD: '1' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('exit', (code) => {
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      if (code !== 0 || !line) return reject(new Error(`Child failed (exit ${code}):\n${out}`));
      resolve(JSON.parse(line.slice('RESULT '.length)));
    });
  });
}

function pad(s, n) {
  return String(s).padEnd(n);
}

// ---------------------------------------------------------------- child

async function runScenario() {
  const { config } = await import('../src/utils/config.js');
  const { pool } = await import('../src/db/pool.js');
  const { redis } = await import('../src/cache/redis.js');
  const { createTenant } = await import('../src/services/tenants.js');
  const { deleteTenant } = await import('../src/db/tenants.js');
  const { insertTemplate } = await import('../src/db/templates.js');
  const { createNotification } = await import('../src/services/notifications.js');
  const { startRelay } = await import('../src/workers/outboxRelay.js');
  const { createRouteWorkers, createDeliveryWorkers, closeWorkers } = await import(
    '../src/workers/createWorkers.js'
  );
  const { closeQueues, obliterateAllQueues } = await import('../src/queue/queues.js');

  await obliterateAllQueues();
  const { tenant } = await createTenant(`Bench lanes=${config.PRIORITY_LANES}`);
  await insertTemplate(tenant.id, { name: 'promo', channel: 'sms', body: 'Big sale today! 50% off.' });
  await insertTemplate(tenant.id, { name: 'otp', channel: 'sms', body: 'Your login code is {{code}}' });

  // The whole pipeline, running while we submit (like production).
  const stopRelay = startRelay({ idleMs: 50 });
  const routers = createRouteWorkers();
  const senders = createDeliveryWorkers({ channels: ['sms'] });

  const notify = (input) =>
    createNotification(tenant.id, { data: {}, ...input }, randomUUID()).then((r) => r.response.id);

  try {
    // 1. The marketing blast.
    const submitStart = Date.now();
    const CHUNK = 100;
    for (let i = 0; i < BULK_COUNT; i += CHUNK) {
      const batch = [];
      for (let j = i; j < Math.min(i + CHUNK, BULK_COUNT); j++) {
        batch.push(
          notify({
            user: { id: `bulk-${j % 100}`, phone: `+9190000${String(j % 100).padStart(5, '0')}` },
            channels: ['sms'],
            template: 'promo',
            category: 'marketing',
            priority: 'bulk',
          }),
        );
      }
      await Promise.all(batch);
    }
    const submitMs = Date.now() - submitStart;

    // 2. The OTP, right behind it.
    const backlogAtOtp = await countUnsentBulk();
    const otpId = await notify({
      user: { id: 'otp-user', phone: '+919999900000' },
      channels: ['sms'],
      template: 'otp',
      data: { code: '482913' },
      category: 'otp',
      priority: 'critical',
    });

    // 3. Wait for it.
    const deadline = Date.now() + 15 * 60 * 1000;
    let otp;
    while (Date.now() < deadline) {
      const { rows } = await pool.query(
        `SELECT n.created_at, d.delivered_at,
                EXTRACT(EPOCH FROM (d.delivered_at - n.created_at)) * 1000 AS latency_ms
           FROM notifications n JOIN deliveries d ON d.notification_id = n.id
          WHERE n.id = $1 AND d.status = 'sent'`,
        [otpId],
      );
      if (rows[0]) {
        otp = rows[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!otp) throw new Error('OTP was not delivered within 15 minutes');

    const { rows: before } = await pool.query(
      `SELECT count(*)::int AS n FROM deliveries d JOIN notifications n ON n.id = d.notification_id
        WHERE n.tenant_id = $1 AND n.priority = 'bulk' AND d.status = 'sent' AND d.delivered_at <= $2`,
      [tenant.id, otp.delivered_at],
    );

    console.log(
      'RESULT ' +
        JSON.stringify({
          lanes: config.PRIORITY_LANES,
          bulkCount: BULK_COUNT,
          submitMs,
          backlogAtOtp,
          otpLatencyMs: Math.round(Number(otp.latency_ms)),
          bulkSentBeforeOtp: before[0].n,
        }),
    );
  } finally {
    await stopRelay();
    await closeWorkers([...routers, ...senders]);
    await obliterateAllQueues();
    await closeQueues();
    await deleteTenant(tenant.id);
    await pool.query(
      `DELETE FROM outbox o WHERE NOT EXISTS
         (SELECT 1 FROM notifications n WHERE n.id::text = o.payload->>'jobId')`,
    );
    // Idempotency cache entries for this temporary tenant.
    const keys = await redis.keys(`idem:${tenant.id}:*`);
    for (let i = 0; i < keys.length; i += 500) await redis.del(...keys.slice(i, i + 500));
    await redis.del(`${config.QUEUE_PREFIX}:mock:sent:sms`);
    await pool.end();
    await redis.quit();
  }

  async function countUnsentBulk() {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM notifications n
        WHERE n.tenant_id = $1 AND n.priority = 'bulk'
          AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.notification_id = n.id AND d.status = 'sent')`,
      [tenant.id],
    );
    return rows[0].n;
  }
}
