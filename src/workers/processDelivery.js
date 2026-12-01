import { UnrecoverableError } from 'bullmq';
import {
  findDeliveryForSending,
  markDeliverySent,
  recordFailedAttempt,
  markDeliveryFailed,
  refreshNotificationStatus,
} from '../db/notifications.js';
import { renderTemplate } from '../services/templates.js';
import { getProvider } from '../services/providers/index.js';
import { ProviderError } from '../services/providers/mock.js';
import { getQueue, DEAD_LETTER_QUEUE } from '../queue/queues.js';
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

  const provider = getProvider(delivery.channel);
  try {
    const to = delivery[ADDRESS[delivery.channel]];
    if (!to) throw new UnrecoverableError(`User has no ${ADDRESS[delivery.channel]}`);
    const { subject, body } = render(delivery);

    await sendWithTimeout(provider, {
      to,
      subject,
      body,
      messageId: deliveryId,
      // Extra context some providers need (the in-app one writes the inbox).
      notificationId: delivery.notification_id,
      category: delivery.category,
    });

    // Remaining at-least-once window: a crash between the send above and the
    // update below means a resend on retry. Exactly-once would need the
    // provider to dedupe on messageId.
    await markDeliverySent(deliveryId, provider.name);
    await refreshNotificationStatus(delivery.notification_id);
    log.info({ channel: delivery.channel }, 'Delivered');
    return { outcome: 'sent' };
  } catch (err) {
    // Permanent errors (bad template, no address) fail now: retrying can't fix them.
    const permanent = err instanceof UnrecoverableError;
    const isLastAttempt = permanent || attempt >= maxAttempts;

    if (isLastAttempt) {
      await markDeliveryFailed(deliveryId, provider.name, err.message);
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
      log.error({ err: err.message, permanent }, 'Delivery failed for good, moved to DLQ');
    } else {
      await recordFailedAttempt(deliveryId, provider.name, err.message);
      log.warn({ err: err.message }, 'Delivery attempt failed, will retry');
    }
    throw err; // tells BullMQ to retry (with backoff) or to stop
  }
}

function render(delivery) {
  if (!delivery.template_body) {
    throw new UnrecoverableError(
      `${delivery.channel} template "${delivery.template_name}" no longer exists`,
    );
  }
  try {
    return renderTemplate(
      {
        channel: delivery.template_channel,
        subject: delivery.template_subject,
        body: delivery.template_body,
      },
      delivery.data,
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
