// Demonstrates the multi-instance WebSocket problem, then the Pub/Sub fix.
//
//   npm run demo:multi-instance
//
// Starts two real API server processes:
//   instance A  port 3101   the user's WebSocket is connected HERE
//   instance B  port 3102   runs the in-app delivery worker, so the message
//                           is processed HERE
// and runs the same scenario twice:
//   REALTIME_PUBSUB=false  B can only push to sockets in its own process
//   REALTIME_PUBSUB=true   B publishes to Redis; A is subscribed and pushes
//
// The relay and router run inside this script. Uses its own queue prefix and
// a temporary tenant, and cleans up afterwards.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const PREFIX = 'pingflow-demo';
process.env.QUEUE_PREFIX = PREFIX;
process.env.LOG_LEVEL = 'silent';

const { pool } = await import('../src/db/pool.js');
const { redis } = await import('../src/cache/redis.js');
const { createTenant } = await import('../src/services/tenants.js');
const { deleteTenant } = await import('../src/db/tenants.js');
const { insertTemplate } = await import('../src/db/templates.js');
const { startRelay } = await import('../src/workers/outboxRelay.js');
const { createRouteWorkers, closeWorkers } = await import('../src/workers/createWorkers.js');
const { closeQueues, obliterateAllQueues } = await import('../src/queue/queues.js');

const SERVER = fileURLToPath(new URL('../src/server.js', import.meta.url));
const A = { name: 'A', port: 3101 };
const B = { name: 'B', port: 3102 };
const WAIT_FOR_MESSAGE_MS = 4000;
const line = () => console.log('-'.repeat(72));

function startInstance({ port }, { pubsub, embedWorker }) {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      QUEUE_PREFIX: PREFIX,
      LOG_LEVEL: 'warn',
      REALTIME_PUBSUB: String(pubsub),
      EMBED_INAPP_WORKER: String(embedWorker),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.on('exit', (code) => {
    if (code && code !== 1 && !child.killed) console.error(`instance on ${port} exited ${code}\n${stderr}`);
  });
  return child;
}

async function waitHealthy(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`instance on port ${port} did not become healthy`);
}

async function stopInstance(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((r) => child.once('exit', r));
  child.kill();
  await exited;
}

const api = (port, apiKey) => async (method, path, body, headers = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      'x-api-key': apiKey,
      // Only with a body: Fastify rejects an empty body labelled as JSON.
      ...(body && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${JSON.stringify(json)}`);
  return json;
};

await obliterateAllQueues();
const { tenant, apiKey } = await createTenant('Multi-instance Demo');
await insertTemplate(tenant.id, {
  name: 'ping',
  channel: 'in_app',
  subject: 'Order update',
  body: 'Your order {{orderId}} is out for delivery',
});

const stopRelay = startRelay({ idleMs: 50 });
const routers = createRouteWorkers();
const results = [];

try {
  for (const pubsub of [false, true]) {
    line();
    console.log(`REALTIME_PUBSUB=${pubsub}`);
    line();
    const a = startInstance(A, { pubsub, embedWorker: false });
    const b = startInstance(B, { pubsub, embedWorker: true });
    try {
      await Promise.all([waitHealthy(A.port), waitHealthy(B.port)]);
      console.log(`  instance A :${A.port} up (no in-app worker)`);
      console.log(`  instance B :${B.port} up (runs the in-app worker)`);

      const userId = `asha-${pubsub}`;
      const viaA = api(A.port, apiKey);

      // 1. The user's browser connects to instance A.
      const { path } = await viaA('POST', `/v1/users/${userId}/realtime-token`);
      const ws = new WebSocket(`ws://127.0.0.1:${A.port}${path}`);
      const received = [];
      ws.on('message', (raw) => received.push(JSON.parse(raw)));
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      console.log(`  user ${userId} connected a WebSocket to instance A`);

      // 2. Send an in-app notification. Only B can process it.
      const orderId = `QB-${Math.floor(Math.random() * 9000 + 1000)}`;
      const { id } = await viaA(
        'POST',
        '/v1/notifications',
        { user: { id: userId }, channels: ['in_app'], template: 'ping', data: { orderId } },
        { 'idempotency-key': randomUUID() },
      );
      console.log(`  notification ${id.slice(0, 8)}... sent (order ${orderId})`);

      // 3. Did it reach the socket on A?
      const started = Date.now();
      while (!received.length && Date.now() - started < WAIT_FOR_MESSAGE_MS) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const gotIt = received.length > 0;
      const waitedMs = Date.now() - started;

      const { rows } = await pool.query(
        `SELECT i.seq, d.provider, d.status FROM deliveries d
           LEFT JOIN inbox i ON i.notification_id = d.notification_id
          WHERE d.notification_id = $1`,
        [id],
      );
      const row = rows[0];
      console.log(
        `  processed on instance B: delivery=${row?.status ?? '?'}, inbox row #${row?.seq ?? '-'} written`,
      );
      console.log(
        gotIt
          ? `  WebSocket on A RECEIVED it ${waitedMs} ms after sending: "${received[0].item.body}"`
          : `  WebSocket on A received NOTHING within ${WAIT_FOR_MESSAGE_MS} ms`,
      );
      console.log(
        gotIt
          ? '  => works: B published to Redis, A was subscribed and pushed it'
          : '  => LOST in real time: B has no socket for this user and nothing tells A.\n' +
              '     (The item is safe in the inbox table; the user only sees it after a reload.)',
      );
      results.push({ pubsub, gotIt, waitedMs, inboxWritten: Boolean(row?.seq) });
      ws.terminate();
    } finally {
      await Promise.all([stopInstance(a), stopInstance(b)]);
    }
  }

  line();
  console.log('SUMMARY');
  for (const r of results) {
    console.log(
      `  REALTIME_PUBSUB=${String(r.pubsub).padEnd(5)}  inbox row written: ${r.inboxWritten ? 'yes' : 'no '}  ` +
        `live push to user on A: ${r.gotIt ? `yes (${r.waitedMs} ms)` : 'NO'}`,
    );
  }
} finally {
  await stopRelay();
  await closeWorkers(routers);
  await obliterateAllQueues();
  await closeQueues();
  await deleteTenant(tenant.id);
  await pool.query(
    `DELETE FROM outbox o WHERE NOT EXISTS
       (SELECT 1 FROM notifications n WHERE n.id::text = o.payload->>'jobId')`,
  );
  const keys = await redis.keys(`idem:${tenant.id}:*`);
  if (keys.length) await redis.del(...keys);
  await pool.end();
  await redis.quit();
}
