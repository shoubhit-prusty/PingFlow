// Token bucket rate limiter, as one Redis Lua script.
//
// A bucket holds up to `capacity` tokens and refills at `ratePerSec`. Each
// request takes one token; an empty bucket means "429, try again in N ms".
// Bursts up to `capacity` are fine; the sustained rate is capped at ratePerSec.
//
// Why Lua: "read tokens -> refill -> take one -> write back" must be ATOMIC.
// Done as separate commands from two API instances, both could read
// tokens=1 and both take it. Redis runs a script as one step, so the limit
// holds across every instance. Each bucket is a small hash with an expiry, so
// idle tenants cost nothing.
//
// Time comes from Redis (TIME), not from each API server's clock, so servers
// with slightly different clocks still agree. Tests can pass `nowMs` instead.

import { redis } from './redis.js';

const SCRIPT = `
local key      = KEYS[1]
local capacity = tonumber(ARGV[1])
local rate     = tonumber(ARGV[2])   -- tokens per millisecond
local cost     = tonumber(ARGV[3])
local now      = tonumber(ARGV[4])   -- optional (tests); default: Redis clock
if not now then
  local t = redis.call('TIME')
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end

local state  = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts     = tonumber(state[2])
if not tokens then              -- new bucket starts full
  tokens = capacity
  ts = now
end
if now > ts then                -- refill for the time that passed
  tokens = math.min(capacity, tokens + (now - ts) * rate)
  ts = now
end

local allowed, retry_after = 0, 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry_after = math.ceil((cost - tokens) / rate)
end

redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', tostring(ts))
-- Forget the bucket once it would be full again anyway.
redis.call('PEXPIRE', key, math.ceil(capacity / rate) + 1000)
-- Lua numbers become integers in replies, so send the fraction as a string.
return { allowed, tostring(tokens), retry_after }
`;

// Registered once; ioredis sends it with EVALSHA (script cached in Redis).
redis.defineCommand('pingflowTokenBucket', { numberOfKeys: 1, lua: SCRIPT });

/**
 * Take `cost` tokens from the bucket at `key`.
 * @returns {{ allowed: boolean, remaining: number, retryAfterMs: number }}
 */
export async function takeToken(key, { capacity, ratePerSec, cost = 1, nowMs }) {
  const [allowed, remaining, retryAfterMs] = await redis.pingflowTokenBucket(
    key,
    capacity,
    ratePerSec / 1000,
    cost,
    nowMs ?? '',
  );
  return { allowed: allowed === 1, remaining: Number(remaining), retryAfterMs: Number(retryAfterMs) };
}
