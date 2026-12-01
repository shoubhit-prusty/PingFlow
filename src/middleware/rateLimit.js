import { takeToken } from '../cache/tokenBucket.js';
import { rateLimitedTotal } from '../utils/metrics.js';
import { config } from '../utils/config.js';

// Fastify onRequest hook for /v1, after `authenticate`: one token per request
// from the tenant's bucket. Limits come from the tenant row, else defaults.
//
// FAIL OPEN: if Redis is unreachable we let the request through. A rate
// limiter protects us from overload; refusing every request because the
// limiter itself is down would turn a Redis blip into a full outage.
export async function rateLimit(request, reply) {
  const tenant = request.tenant;
  const capacity = tenant.rate_limit_burst ?? config.RATE_LIMIT_BURST;
  const ratePerSec = tenant.rate_limit_per_sec ?? config.RATE_LIMIT_RPS;

  let result;
  try {
    result = await takeToken(`${config.QUEUE_PREFIX}:ratelimit:${tenant.id}`, {
      capacity,
      ratePerSec,
    });
  } catch (err) {
    request.log.warn({ err: err.message }, 'Rate limiter unavailable, allowing request');
    return;
  }

  // Standard-ish headers so clients can pace themselves.
  reply.header('ratelimit-limit', capacity);
  reply.header('ratelimit-remaining', Math.floor(result.remaining));

  if (!result.allowed) {
    rateLimitedTotal.inc();
    const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    return reply
      .code(429)
      .header('retry-after', retryAfterSec)
      .send({
        error: 'rate_limited',
        message: `Too many requests: ${ratePerSec}/s with bursts up to ${capacity}. Retry in ${retryAfterSec}s.`,
      });
  }
}
