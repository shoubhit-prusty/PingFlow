import { pool } from '../db/pool.js';
import { redis } from '../cache/redis.js';

const CHECK_TIMEOUT_MS = 1000;

// A dependency that hangs is as bad as one that's down, so every check
// gets a timeout. Otherwise /health itself would hang.
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function check(fn) {
  const start = performance.now();
  try {
    await withTimeout(fn(), CHECK_TIMEOUT_MS);
    return { status: 'ok', latencyMs: Math.round(performance.now() - start) };
  } catch (err) {
    return { status: 'down', error: err.message };
  }
}

export async function healthRoutes(app) {
  app.get('/health', async (request, reply) => {
    // Run both checks in parallel; total time is the slower one, not the sum.
    const [postgres, redisCheck] = await Promise.all([
      check(() => pool.query('SELECT 1')),
      check(() => redis.ping()),
    ]);

    const healthy = postgres.status === 'ok' && redisCheck.status === 'ok';

    // 503 tells a load balancer / orchestrator to stop sending traffic here.
    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'degraded',
      checks: { postgres, redis: redisCheck },
    });
  });
}
