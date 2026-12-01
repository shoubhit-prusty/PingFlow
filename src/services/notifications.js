import { withTransaction } from '../db/pool.js';
import {
  upsertUser,
  insertNotification,
  insertDelivery,
  findNotification,
  findNotificationByIdempotencyKey,
} from '../db/notifications.js';
import { insertOutboxMessage } from '../db/outbox.js';
import { findTemplate } from '../db/templates.js';
import { renderTemplate } from './templates.js';
import { withIdempotency, hashRequest, assertSameRequest } from './idempotency.js';
import { EMAIL_QUEUE } from '../queue/queues.js';
import { HttpError } from '../utils/errors.js';
import { maybeCrash } from '../utils/faults.js';

// What POST /v1/notifications answers. A new notification is always
// 'pending', so a replay can rebuild the exact original response from the id.
const acceptedResponse = (id) => ({ id, status: 'pending' });

export async function createNotification(tenantId, input, idempotencyKey) {
  const requestHash = hashRequest(input);
  return withIdempotency(tenantId, idempotencyKey, requestHash, () =>
    createOnce(tenantId, input, idempotencyKey, requestHash),
  );
}

async function createOnce(tenantId, input, idempotencyKey, requestHash) {
  // 1. Fail fast on problems the client can fix, before writing anything.
  const template = await findTemplate(tenantId, input.template, 'email');
  if (!template) {
    throw new HttpError(422, 'template_not_found', `No email template named "${input.template}"`);
  }
  renderTemplate(template, input.data); // throws 422 if a variable is missing

  // 2. Save user + notification + delivery + outbox message atomically.
  let saved;
  try {
    saved = await withTransaction(async (client) => {
      const userId = await upsertUser(client, tenantId, {
        externalId: input.user.id,
        email: input.user.email,
      });
      const notification = await insertNotification(client, {
        tenantId,
        userId,
        category: input.category,
        priority: input.priority,
        idempotencyKey,
        requestHash,
        templateName: input.template,
        data: input.data,
      });
      const deliveryId = await insertDelivery(client, notification.id, 'email');

      // Transactional outbox: the "please publish this job" message is saved
      // in the SAME transaction as the notification. The relay publishes it.
      await insertOutboxMessage(client, {
        queue: EMAIL_QUEUE,
        jobName: 'send-email',
        jobId: deliveryId,
        data: { deliveryId },
      });
      return notification;
    });
  } catch (err) {
    // 23505 = unique_violation on (tenant_id, idempotency_key).
    // Another request with this key already committed (Redis didn't know:
    // expired, evicted, down, or a true race). The database is the source of
    // truth: return the existing notification instead of an error.
    if (err.code === '23505' && err.constraint === 'notifications_tenant_idempotency_key') {
      const existing = await findNotificationByIdempotencyKey(tenantId, idempotencyKey);
      assertSameRequest(existing.request_hash, requestHash);
      return { response: acceptedResponse(existing.id), replayed: true };
    }
    throw err;
  }

  // No Redis write here any more. Once the transaction above has committed,
  // the outbox row guarantees the job gets published, even if this process
  // dies on the very next line (which is what this fault point simulates).
  maybeCrash('after_db_commit');

  return { response: acceptedResponse(saved.id), replayed: false };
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
    template: n.template_name,
    userId: n.user_external_id,
    createdAt: n.created_at,
    deliveries: n.deliveries,
  };
}
