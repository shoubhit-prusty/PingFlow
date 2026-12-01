import { UnrecoverableError } from 'bullmq';
import {
  findDeliveryForSending,
  markDeliverySent,
  recordFailedAttempt,
  markDeliveryFailed,
  refreshNotificationStatus,
} from '../db/notifications.js';
import { renderTemplate } from '../services/templates.js';
import { getProviderChain } from '../services/providers/index.js';
import { getBreaker } from '../services/providers/breakers.js';
import { ProviderError } from '../services/providers/mock.js';
import { CircuitOpenError } from '../utils/circuitBreaker.js';
import { getQueue, DEAD_LETTER_QUEUE } from '../queue/queues.js';
import {
  deliveriesTotal,
  deliveryLatency,
  providerRequestDuration,
  failoversTotal,
} from '../utils/metrics.js';
import { config } from '../utils/config.js';
import { logger } from '../utils/logger.js';

const ADDRESS = { email: 'email', sms: 'phone', push: 'push_token', in_app: 'user_id' };

/**
 * Handles one delivery job, for any channel: load -> render -> send -> record.
 * Kept separate from the BullMQ Worker so tests can call it directly.
 *
 * attempt / maxAttempts come from BullMQ and tell us whether a failure will
 * be retried or is the last one (-> dead-letter queue).
 *
 * IDEMPOTENT: delivery is at-least-once, so this can run more than once for
 * the same delivery. A delivery already in a final state is skipped, and
 * every status UPDATE is guarded, so a second run has no side effects.
 */
export async function processDelivery(deliveryId, { attempt = 1, maxAttempts = 1 } = {}) {
  const log = logger.child({ deliveryId, attempt, maxAttempts });

  const delivery = await findDeliveryForSending(deliveryId);
  if (!delivery) {
    log.warn('Delivery not found, skipping job');
    return { outcome: 'missing' };
  }
  if (['sent', 'failed', 'skipped'].includes(delivery.status)) {
    log.info({ status: delivery.status }, 'Delivery already final, skipping duplicate job');
    return { outcome: 'skipped' };
  }

  const chain = getProviderChain(delivery.channel);
  let providerName = chain[0].name; // for the failure record if we fail early
  try {
    const to = delivery[ADDRESS[delivery.channel]];
    if (!to) throw new UnrecoverableError(`User has no ${ADDRESS[delivery.channel]}`);
    const { subject, body } = render(delivery);

    const provider = await sendWithFailover(chain, delivery.channel, {
      to,
      subject,
      body,
      messageId: deliveryId,
      // Extra context some providers need (the in-app one writes the inbox).
      notificationId: delivery.notification_id,
      category: delivery.category,
    }, (name) => {
      providerName = name;
    });

    // Remaining at-least-once window: a crash between the send above and the
    // update below means a resend on retry. Exactly-once would need the
    // provider to dedupe on messageId.
    await markDeliverySent(deliveryId, provider.name);
    await refreshNotificationStatus(delivery.notification_id);

    deliveriesTotal.inc({ channel: delivery.channel, provider: provider.name, status: 'sent' });
    deliveryLatency.observe(
      { channel: delivery.channel, priority: delivery.priority },
      (Date.now() - dueAt(delivery)) / 1000,
    );
    log.info({ channel: delivery.channel, provider: provider.name }, 'Delivered');
    return { outcome: 'sent', provider: provider.name };
  } catch (err) {
    // Permanent errors (bad template, no address) fail now: retrying can't fix them.
    const permanent = err instanceof UnrecoverableError;
    const isLastAttempt = permanent || attempt >= maxAttempts;

    if (isLastAttempt) {
      await markDeliveryFailed(deliveryId, providerName, err.message);
      await refreshNotificationStatus(delivery.notification_id);
      // The DB row is the source of truth; the DLQ job is the work item for a
      // person to inspect and replay.
      await getQueue(DEAD_LETTER_QUEUE).add(
        'dead-delivery',
        {
          stage: 'delivery',
          channel: delivery.channel,
          deliveryId,
          notificationId: delivery.notification_id,
          error: err.message,
          attempts: attempt,
          permanent,
          failedAt: new Date().toISOString(),
        },
        { jobId: deliveryId }, // a delivery is dead-lettered once
      );
      deliveriesTotal.inc({ channel: delivery.channel, provider: providerName, status: 'failed' });
      log.error({ err: err.message, permanent }, 'Delivery failed for good, moved to DLQ');
    } else {
      await recordFailedAttempt(deliveryId, providerName, err.message);
      deliveriesTotal.inc({ channel: delivery.channel, provider: providerName, status: 'retry' });
      log.warn({ err: err.message }, 'Delivery attempt failed, will retry');
    }
    throw err; // tells BullMQ to retry (with backoff) or to stop
  }
}

/**
 * Try the providers in order, each behind its circuit breaker.
 *
 * FAILOVER RULE: only skip to the next provider when this one's circuit is
 * OPEN (we know we didn't call it). If a call is actually made and fails, we
 * do NOT immediately try the backup on the same attempt: the failure may be
 * ambiguous (a timeout where the email went out anyway), and sending through
 * a second provider could deliver it twice. Instead the job retries with
 * backoff; once failures trip the breaker, later attempts go straight to the
 * backup without touching the broken primary.
 */
async function sendWithFailover(chain, channel, message, onTry) {
  let lastError;
  for (const [i, provider] of chain.entries()) {
    onTry(provider.name);
    const started = performance.now();
    try {
      await getBreaker(provider.name).exec(() => sendWithTimeout(provider, message));
      providerRequestDuration.observe(
        { provider: provider.name, outcome: 'success' },
        (performance.now() - started) / 1000,
      );
      if (i > 0) failoversTotal.inc({ channel, from: chain[0].name, to: provider.name });
      return provider;
    } catch (err) {
      lastError = err;
      if (err instanceof CircuitOpenError) continue; // not called: safe to try the next one
      providerRequestDuration.observe(
        { provider: provider.name, outcome: 'error' },
        (performance.now() - started) / 1000,
      );
      throw err;
    }
  }
  throw lastError; // every circuit is open: retry later with backoff
}

// When this delivery became due: the latest of created, scheduled and the
// quiet-hours hold. Latency is measured from there, so a message that was
// MEANT to wait until 8am doesn't count as 10 hours slow.
function dueAt(d) {
  return Math.max(
    new Date(d.created_at).getTime(),
    d.scheduled_at ? new Date(d.scheduled_at).getTime() : 0,
    d.not_before ? new Date(d.not_before).getTime() : 0,
  );
}

function render(delivery) {
  if (!delivery.template_body) {
    throw new UnrecoverableError(
      `${delivery.channel} template "${delivery.template_name}" no longer exists`,
    );
  }
  // A digest leader carries the combined count and items (set by the router).
  const data = delivery.digest
    ? { ...delivery.data, digestCount: delivery.digest.count, digestItems: delivery.digest.items }
    : delivery.data;
  try {
    return renderTemplate(
      {
        channel: delivery.template_channel,
        subject: delivery.template_subject,
        body: delivery.template_body,
      },
      data,
    );
  } catch (err) {
    throw new UnrecoverableError(err.message);
  }
}

// A provider that hangs is as bad as one that's down. Abort after
// PROVIDER_TIMEOUT_MS and treat it as a (retryable) failure.
async function sendWithTimeout(provider, message) {
  const ms = config.PROVIDER_TIMEOUT_MS;
  const signal = AbortSignal.timeout(ms);
  const timedOut = new Promise((_, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(new ProviderError(`${provider.name} timed out after ${ms}ms`)),
      { once: true },
    );
  });
  const sending = provider.send({ ...message, signal });
  try {
    return await Promise.race([sending, timedOut]);
  } finally {
    sending.catch(() => {}); // the loser of the race may still reject later
  }
}
