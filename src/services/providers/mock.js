// Mock providers with a chaos switch, one per channel.
//
// Modes:
//   normal  deliver
//   fail    always fail                    -> exercises retries and the DLQ
//   flaky   fail with probability failRate (default 0.5)
//   slow    wait delayMs before delivering  -> exercises the provider timeout
//
// The mode lives in Redis, not in memory, so the API's admin endpoint can
// change it for workers running in another process, with no restart.
// Keys include QUEUE_PREFIX, so tests and benchmarks never change dev modes.

import { setTimeout as sleep } from 'node:timers/promises';
import { redis } from '../../cache/redis.js';
import { config } from '../../utils/config.js';

// A temporary provider-side failure: worth retrying.
export class ProviderError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProviderError';
  }
}

const DEFAULT_MODE = Object.freeze({
  mode: config.MOCK_PROVIDER_MODE,
  failRate: 0.5,
  delayMs: 15000,
});

/**
 * deliver({ to, subject, body, messageId, signal }) does the "real" work of
 * the channel (SMTP for email, a fake network call for SMS/push).
 */
// `key` identifies this provider's chaos switch (two providers on the same
// channel, like primary and backup email, need separate switches).
export function createMockProvider({ channel, deliver, key = channel, name = `mock-${channel}` }) {
  const modeKey = `${config.QUEUE_PREFIX}:mock:${key}`;

  async function getMode() {
    const stored = await redis.get(modeKey);
    return stored ? { ...DEFAULT_MODE, ...JSON.parse(stored) } : { ...DEFAULT_MODE };
  }

  return {
    key,
    name,
    channel,
    getMode,

    async setMode(settings) {
      const mode = { ...DEFAULT_MODE, ...settings };
      await redis.set(modeKey, JSON.stringify(mode));
      return mode;
    },

    async resetMode() {
      await redis.del(modeKey);
      return { ...DEFAULT_MODE };
    },

    // `signal` aborts the send (used for timeouts): an aborted slow send never
    // reaches deliver(), so a timed-out attempt can't ALSO deliver late.
    async send(message) {
      const { mode, failRate, delayMs } = await getMode();
      if (mode === 'fail') {
        throw new ProviderError(`Mock ${channel} provider: 503 Service Unavailable (mode=fail)`);
      }
      if (mode === 'flaky' && Math.random() < failRate) {
        throw new ProviderError(
          `Mock ${channel} provider: 503 Service Unavailable (mode=flaky, failRate=${failRate})`,
        );
      }
      if (mode === 'slow') {
        await sleep(delayMs, undefined, { signal: message.signal });
      }
      message.signal?.throwIfAborted();
      await deliver(message);
    },
  };
}

// For SMS and push mocks: "sent" messages are kept in a capped Redis list so
// you can see them (there's no MailHog for SMS):
//   docker compose exec redis redis-cli LRANGE pingflow:mock:sent:sms 0 9
export async function recordSent(channel, message) {
  const key = `${config.QUEUE_PREFIX}:mock:sent:${channel}`;
  await redis
    .multi()
    .lpush(key, JSON.stringify({ ...message, sentAt: new Date().toISOString() }))
    .ltrim(key, 0, 999)
    .exec();
}

export async function listSent(channel, count = 1000) {
  const items = await redis.lrange(`${config.QUEUE_PREFIX}:mock:sent:${channel}`, 0, count - 1);
  return items.map((s) => JSON.parse(s));
}
