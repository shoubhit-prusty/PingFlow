import { UnrecoverableError } from 'bullmq';
import {
  findDeliveryForSending,
  markDeliverySent,
  recordFailedAttempt,
  markDeliveryFailed,
  setNotificationStatus,
} from '../db/notifications.js';
import { renderTemplate } from '../services/templates.js';
import * as emailProvider from '../services/providers/mockEmail.js';
import { ProviderError, MOCK_EMAIL_PROVIDER } from '../services/providers/mockEmail.js';
import { emailDeadLetterQueue } from '../queue/queues.js';
import { config } from '../utils/config.js';
import { logger } from '../utils/logger.js';

const PROVIDER = MOCK_EMAIL_PROVIDER;

/**
 * Handles one email job: load -> render -> send -> record the result.
 * Kept separate from the BullMQ Worker so tests can call it directly.
 *
 * attempt / maxAttempts come from BullMQ and tell us whether a failure will
 * be retried or is the last one (-> dead-letter queue).
 *
 * IDEMPOTENT: delivery is at-least-once, so this can run more than once for
 * the same delivery (relay republish, a stalled job re-run after a worker
 * died). A delivery that already reached a final state is skipped, and every
 * status UPDATE is guarded, so a second run has no side effects.
 */
export async function processEmailDelivery(deliveryId, { attempt = 1, maxAttempts = 1 } = {}) {
  const log = logger.child({ deliveryId, attempt, maxAttempts });

  const delivery = await findDeliveryForSending(deliveryId);
  if (!delivery) {
    // The notification was deleted after the job was queued. Nothing to do.
    log.warn('Delivery not found, skipping job');
    return { outcome: 'missing' };
  }
  if (delivery.status === 'sent' || delivery.status === 'failed') {
    log.info({ status: delivery.status }, 'Delivery already final, skipping duplicate job');
    return { outcome: 'skipped' };
  }

  try {
    const { subject, body } = render(delivery);
    await sendWithTimeout({ to: delivery.email, subject, html: body, deliveryId });

    // Remaining at-least-once window: if we crash between the line above and
    // the one below, the email went out but isn't recorded, and the retry
    // sends it again. Exactly-once would need the provider to dedupe; the
    // stable Message-ID gives it what it needs to do that.
    await markDeliverySent(deliveryId, PROVIDER);
    // Email is the only channel for now, so its result is the notification's.
    await setNotificationStatus(delivery.notification_id, 'completed');
    log.info('Email sent');
    return { outcome: 'sent' };
  } catch (err) {
    // Permanent errors (bad template) fail now; retrying can't fix them.
    const permanent = err instanceof UnrecoverableError;
    const isLastAttempt = permanent || attempt >= maxAttempts;

    if (isLastAttempt) {
      await markDeliveryFailed(deliveryId, PROVIDER, err.message);
      await setNotificationStatus(delivery.notification_id, 'failed');
      // The DB row (status 'failed') is the source of truth. The DLQ job is
      // the work item for a person to look at and replay.
      await emailDeadLetterQueue.add(
        'dead-email',
        {
          deliveryId,
          notificationId: delivery.notification_id,
          error: err.message,
          attempts: attempt,
          permanent,
          failedAt: new Date().toISOString(),
        },
        { jobId: deliveryId }, // idempotent: a delivery is dead-lettered once
      );
      log.error({ err: err.message, permanent }, 'Email failed for good, moved to DLQ');
    } else {
      await recordFailedAttempt(deliveryId, PROVIDER, err.message);
      log.warn({ err: err.message }, 'Email attempt failed, will retry');
    }

    throw err; // tells BullMQ to retry (with backoff) or to stop
  }
}

function render(delivery) {
  if (!delivery.template_body) {
    throw new UnrecoverableError(`Template "${delivery.template_name}" no longer exists`);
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
// EMAIL_SEND_TIMEOUT_MS and treat it as a (retryable) failure.
async function sendWithTimeout({ to, subject, html, deliveryId }) {
  const ms = config.EMAIL_SEND_TIMEOUT_MS;
  const signal = AbortSignal.timeout(ms);
  const timedOut = new Promise((_, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(new ProviderError(`Provider timed out after ${ms}ms`)),
      { once: true },
    );
  });
  const sending = emailProvider.send({
    to,
    subject,
    html,
    messageId: `<${deliveryId}@pingflow.local>`,
    signal,
  });
  try {
    return await Promise.race([sending, timedOut]);
  } finally {
    sending.catch(() => {}); // the loser of the race may still reject later
  }
}
