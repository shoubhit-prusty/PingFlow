import { Redis } from 'ioredis';
import { config } from '../utils/config.js';
import { logger } from '../utils/logger.js';

// Shared Redis client for general commands (cache, health checks).
// BullMQ and Pub/Sub will get their own connections in later parts, because
// a subscribed connection can't run normal commands.
export const redis = new Redis(config.REDIS_URL, {
  // Give up on a command after one retry instead of waiting forever,
  // so a Redis outage shows up as an error (and a failing /health) quickly.
  maxRetriesPerRequest: 1,
});

// Connection settings for BullMQ. We pass plain options (not our client)
// because BullMQ opens its own connections with the settings it needs,
// e.g. workers block on Redis and require maxRetriesPerRequest: null.
export function bullConnection() {
  const url = new URL(config.REDIS_URL);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined,
    db: url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0,
  };
}

redis.on('error', (err) => {
  logger.error({ err: err.message }, 'Redis connection error');
});
