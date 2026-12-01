// Idempotency for POST requests.
//
// Two layers, with different jobs:
//
//  1. Postgres UNIQUE (tenant_id, idempotency_key)  -> the GUARANTEE.
//     Even if two identical requests race, only one row can be inserted.
//     The loser looks up the winner's row and returns that.
//
//  2. Redis (this file)                              -> the FAST PATH.
//     - A retry of a finished request is answered from Redis without
//       opening a Postgres transaction.
//     - While the first request is still running, a retry gets
//       409 "in progress" instead of racing it.
//     If Redis is down or the key expired, we just skip this layer:
//     correctness never depends on Redis.

import { createHash } from 'node:crypto';
import { redis } from '../cache/redis.js';
import { HttpError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

const RESULT_TTL_SECONDS = 24 * 60 * 60; // retries are accepted for 24h
const IN_PROGRESS_TTL_SECONDS = 30; // if the first request dies, unlock after 30s

// Same logical request => same hash, regardless of JSON key order.
export function hashRequest(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function assertSameRequest(storedHash, requestHash) {
  // storedHash is null for rows created before hashes existed: can't compare.
  if (storedHash && storedHash !== requestHash) {
    throw new HttpError(
      422,
      'idempotency_key_reused',
      'This Idempotency-Key was already used with a different request body',
    );
  }
}

// Redis calls that must never break the request: on error, log and act as if
// Redis had no data (the database layer still protects us).
async function tryRedis(fn) {
  try {
    return await fn();
  } catch (err) {
    logger.warn({ err: err.message }, 'Idempotency cache unavailable, relying on database');
    return undefined;
  }
}

/**
 * Run `fn` at most once per (tenant, key).
 * `fn` must return { response, replayed } (replayed = true when the DB layer
 * found an existing row). Returns { response, replayed }.
 */
export async function withIdempotency(tenantId, idempotencyKey, requestHash, fn) {
  const cacheKey = `idem:${tenantId}:${idempotencyKey}`;

  // 1. Seen before? Replay, or report "still running".
  const cached = await tryRedis(() => redis.get(cacheKey));
  if (cached) return replayFromCache(JSON.parse(cached), requestHash);

  // 2. Claim the key. NX = only if nobody else holds it. Atomic in Redis,
  //    so exactly one of two simultaneous requests wins.
  const claimed = await tryRedis(() =>
    redis.set(
      cacheKey,
      JSON.stringify({ state: 'in_progress', requestHash }),
      'EX',
      IN_PROGRESS_TTL_SECONDS,
      'NX',
    ),
  );
  if (claimed === null) {
    // Lost the race: someone claimed it between our GET and SET.
    const current = await tryRedis(() => redis.get(cacheKey));
    if (current) return replayFromCache(JSON.parse(current), requestHash);
  }

  // 3. Do the work. On success remember the response; on failure release
  //    the key so the client's retry can try again.
  try {
    const result = await fn();
    await tryRedis(() =>
      redis.set(
        cacheKey,
        JSON.stringify({ state: 'done', requestHash, response: result.response }),
        'EX',
        RESULT_TTL_SECONDS,
      ),
    );
    return result;
  } catch (err) {
    await tryRedis(() => redis.del(cacheKey));
    throw err;
  }
}

function replayFromCache(entry, requestHash) {
  assertSameRequest(entry.requestHash, requestHash);
  if (entry.state === 'in_progress') {
    throw new HttpError(
      409,
      'request_in_progress',
      'A request with this Idempotency-Key is still being processed, retry shortly',
    );
  }
  return { response: entry.response, replayed: true };
}
