import {
  findNotificationForRouting,
  insertDeliveries,
  buildDigest,
  refreshNotificationStatus,
  setNotificationStatus,
} from '../db/notifications.js';
import { findDisabledChannels } from '../db/users.js';
import { getQueue, queueName, laneFor, DEAD_LETTER_QUEUE } from '../queue/queues.js';
import { quietHoursDelayMs } from '../utils/quietHours.js';
import { deliveriesTotal } from '../utils/metrics.js';
import { logger } from '../utils/logger.js';

const CONTACT = { email: 'email', sms: 'phone', push: 'push_token', in_app: 'user_id' };

/**
 * Router: turns one notification into one delivery job per allowed channel.
 *
 *   1. drop channels the user switched off for this category -> 'skipped'
 *   2. drop channels we have no address for                  -> 'skipped'
 *   3. inside the user's quiet hours, hold non-critical deliveries until
 *      the quiet hours end (BullMQ delay + not_before)
 *   4. enqueue each remaining delivery on its channel's priority lane
 *
 * Runs at SEND time (scheduled notifications are delayed before this step),
 * so a preference changed after the request is still respected.
 *
 * IDEMPOTENT: deliveries are inserted with ON CONFLICT DO NOTHING and jobs use
 * jobId = deliveryId. If the router crashes halfway, BullMQ retries the route
 * job and the second run fills in only what's missing. That's also why
 * enqueuing directly here is safe without another outbox: the route job
 * itself stays in Redis until this function succeeds.
 */
export async function routeNotification(notificationId, { attempt = 1, maxAttempts = 1 } = {}) {
  const log = logger.child({ notificationId, attempt });
  try {
    const n = await findNotificationForRouting(notificationId);
    if (!n) {
      log.warn('Notification not found, skipping route job');
      return { outcome: 'missing' };
    }
    if (!['pending', 'processing'].includes(n.status)) {
      log.info({ status: n.status }, 'Notification already final, skipping route job');
      return { outcome: 'skipped' };
    }

    // Digest leader: its window has closed; fold in everyone who joined.
    if (n.digest_window_sec) {
      const digest = await buildDigest(n.id, n.data);
      log.info({ digestCount: digest.count }, 'Digest closed');
    }

    const now = new Date();
    const disabled = await findDisabledChannels(n.user_id, n.category);
    // Critical messages (OTP, security) ignore quiet hours: a login code
    // delivered at 8am is useless.
    const holdMs =
      n.priority === 'critical'
        ? 0
        : quietHoursDelayMs(now, {
            timezone: n.timezone,
            start: n.quiet_hours_start,
            end: n.quiet_hours_end,
          });
    const notBefore = holdMs > 0 ? new Date(now.getTime() + holdMs) : null;

    const plans = n.channels.map((channel) => {
      if (disabled.has(channel)) {
        return {
          channel,
          status: 'skipped',
          reason: `User disabled ${channel} for category "${n.category}"`,
        };
      }
      if (!n[CONTACT[channel]]) {
        return { channel, status: 'skipped', reason: `User has no ${CONTACT[channel]}` };
      }
      return { channel, status: 'queued', notBefore };
    });

    const deliveries = await insertDeliveries(n.id, plans);

    const lane = laneFor(n.priority);
    for (const d of deliveries.filter((x) => x.status === 'queued')) {
      // Recompute from the stored not_before, so a retried route job keeps the
      // original hold instead of starting a new one.
      const delay = d.not_before ? Math.max(0, new Date(d.not_before).getTime() - Date.now()) : 0;
      await getQueue(queueName(d.channel, lane)).add(
        'deliver',
        { deliveryId: d.id },
        { jobId: d.id, delay },
      );
    }

    for (const p of plans.filter((x) => x.status === 'skipped')) {
      deliveriesTotal.inc({ channel: p.channel, provider: 'none', status: 'skipped' });
    }
    await refreshNotificationStatus(n.id); // all skipped -> 'cancelled'
    log.info(
      {
        lane,
        queued: plans.filter((p) => p.status === 'queued').map((p) => p.channel),
        skipped: plans.filter((p) => p.status === 'skipped').map((p) => p.channel),
        holdMs,
      },
      'Notification routed',
    );
    return { outcome: 'routed', plans, holdMs };
  } catch (err) {
    if (attempt >= maxAttempts) {
      await setNotificationStatus(notificationId, 'failed');
      await getQueue(DEAD_LETTER_QUEUE).add(
        'dead-route',
        { stage: 'route', notificationId, error: err.message, attempts: attempt },
        { jobId: `route-${notificationId}` },
      );
      log.error({ err: err.message }, 'Routing failed for good, moved to DLQ');
    }
    throw err;
  }
}
