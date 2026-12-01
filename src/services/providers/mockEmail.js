// Mock email provider with a chaos switch.
//
// Modes:
//   normal  send through SMTP (MailHog)
//   fail    always fail                 -> exercises retries and the DLQ
//   flaky   fail with probability failRate (default 0.5)
//   slow    wait delayMs before sending  -> exercises the send timeout
//
// The mode lives in Redis, not in memory, so the API's admin endpoint can
// change it for a worker running in another process, with no restart.
// The key includes QUEUE_PREFIX, so tests never change the dev mode.

import { setTimeout as sleep } from 'node:timers/promises';
import { redis } from '../../cache/redis.js';
import { sendEmail } from '../mailer.js';
import { config } from '../../utils/config.js';

export const MOCK_EMAIL_PROVIDER = 'mock-email';

const MODE_KEY = `${config.QUEUE_PREFIX}:mock:email-provider`;
const DEFAULTS = Object.freeze({ mode: config.MOCK_EMAIL_MODE, failRate: 0.5, delayMs: 15000 });

// A temporary provider-side failure: worth retrying.
export class ProviderError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProviderError';
  }
}

export async function getMockMode() {
  const stored = await redis.get(MODE_KEY);
  return stored ? { ...DEFAULTS, ...JSON.parse(stored) } : { ...DEFAULTS };
}

export async function setMockMode(settings) {
  const mode = { ...DEFAULTS, ...settings };
  await redis.set(MODE_KEY, JSON.stringify(mode));
  return mode;
}

export async function resetMockMode() {
  await redis.del(MODE_KEY);
  return { ...DEFAULTS };
}

// `signal` aborts the send (used for timeouts): an aborted slow send never
// reaches SMTP, so a timed-out attempt can't ALSO deliver the email.
export async function send({ to, subject, html, messageId, signal }) {
  const { mode, failRate, delayMs } = await getMockMode();

  if (mode === 'fail') {
    throw new ProviderError('Mock provider: 503 Service Unavailable (mode=fail)');
  }
  if (mode === 'flaky' && Math.random() < failRate) {
    throw new ProviderError(`Mock provider: 503 Service Unavailable (mode=flaky, failRate=${failRate})`);
  }
  if (mode === 'slow') {
    await sleep(delayMs, undefined, { signal });
  }

  signal?.throwIfAborted();
  await sendEmail({ to, subject, html, messageId });
}
