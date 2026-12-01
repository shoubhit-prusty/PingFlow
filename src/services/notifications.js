import { withTransaction } from '../db/pool.js';
import {
  insertNotification,
  findNotification,
  findNotificationByIdempotencyKey,
} from '../db/notifications.js';
import { upsertUser, findUser } from '../db/users.js';
import { insertOutboxMessage } from '../db/outbox.js';
import { findTemplate } from '../db/templates.js';
import { renderTemplate } from './templates.js';
import { withIdempotency, hashRequest, assertSameRequest } from './idempotency.js';
import { ROUTE_STAGE, PRIORITY_RANK, laneFor, queueName } from '../queue/queues.js';
import { HttpError } from '../utils/errors.js';
import { maybeCrash } from '../utils/faults.js';

// What POST /v1/notifications answers. A new notification is always
// 'pending', so a replay can rebuild the exact original response from the id.
const acceptedResponse = (id) => ({ id, status: 'pending' });

// Where each channel's address lives. In-app needs none: the user is the address.
const CONTACT_FIELD = { email: 'email', sms: 'phone', push: 'pushToken', in_app: null };

export async function createNotification(tenantId, input, idempotencyKey) {
  const requestHash = hashRequest(input);
  return withIdempotency(tenantId, idempotencyKey, requestHash, () =>
    createOnce(tenantId, input, idempotencyKey, requestHash),
  );
}

// Fail fast on problems the client can fix, before writing anything:
// every requested channel needs a template, its variables, and an address.
async function validateChannels(tenantId, input) {
  const stored = await findUser(tenantId, input.user.id);
  const contact = {
    email: input.user.email ?? stored?.email,
    phone: input.user.phone ?? stored?.phone,
    pushToken: input.user.pushToken ?? stored?.push_token,
  };

  for (const channel of input.channels) {
    if (CONTACT_FIELD[channel] && !contact[CONTACT_FIELD[channel]]) {
      throw new HttpError(
        422,
        'missing_contact',
        `Channel "${channel}" needs user.${CONTACT_FIELD[channel]}`,
      );
    }
    const template = await findTemplate(tenantId, input.template, channel);
    if (!template) {
      throw new HttpError(
        422,
        'template_not_found',
        `No ${channel} template named "${input.template}"`,
      );
    }
    renderTemplate(template, input.data); // throws 422 if a variable is missing
  }
}

async function createOnce(tenantId, input, idempotencyKey, requestHash) {
  await validateChannels(tenantId, input);

  // Save user + notification + outbox message atomically.
  // Deliveries are NOT created here any more: the router creates them at
  // send time, after checking preferences and quiet hours.
  let notification;
  try {
    notification = await withTransaction(async (client) => {
      const user = await upsertUser(client, tenantId, {
        externalId: input.user.id,
        email: input.user.email,
        phone: input.user.phone,
        pushToken: input.user.pushToken,
      });
      const created = await insertNotification(client, {
        tenantId,
        userId: user.id,
        category: input.category,
        priority: input.priority,
        channels: input.channels,
        idempotencyKey,
        requestHash,
        templateName: input.template,
        data: input.data,
        scheduledAt: input.scheduledAt,
      });

      // Transactional outbox: "route this notification", in the SAME
      // transaction. The priority decides how soon the relay publishes it
      // and which lane of the route queue it lands in.
      await insertOutboxMessage(
        client,
        {
          queue: queueName(ROUTE_STAGE, laneFor(input.priority)),
          jobName: 'route',
          jobId: created.id,
          data: { notificationId: created.id },
          // The relay turns this into a BullMQ delay: routing (and so the
          // preference check) happens at send time, not request time.
          scheduledAt: input.scheduledAt ?? null,
        },
        PRIORITY_RANK[input.priority],
      );
      return created;
    });
  } catch (err) {
    // 23505 = unique_violation on (tenant_id, idempotency_key).
    // Another request with this key already committed (Redis didn't know).
    // The database is the source of truth: return the existing notification.
    if (err.code === '23505' && err.constraint === 'notifications_tenant_idempotency_key') {
      const existing = await findNotificationByIdempotencyKey(tenantId, idempotencyKey);
      assertSameRequest(existing.request_hash, requestHash);
      return { response: acceptedResponse(existing.id), replayed: true };
    }
    throw err;
  }

  // Once the transaction has committed, the outbox row guarantees the job is
  // published, even if this process dies right here (this fault point).
  maybeCrash('after_db_commit');

  return { response: acceptedResponse(notification.id), replayed: false };
}

export async function getNotification(tenantId, id) {
  const n = await findNotification(tenantId, id);
  // 404 (not 403) for other tenants' notifications: don't even confirm it exists.
  if (!n) throw new HttpError(404, 'not_found', 'Notification not found');
  return {
    id: n.id,
    status: n.status,
    category: n.category,
    priority: n.priority,
    channels: n.channels,
    template: n.template_name,
    userId: n.user_external_id,
    scheduledAt: n.scheduled_at,
    createdAt: n.created_at,
    deliveries: n.deliveries,
  };
}
