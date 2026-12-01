import { randomUUID } from 'node:crypto';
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
import { joinDigest, releaseDigest, DIGEST_GRACE_MS } from './digest.js';
import { HttpError } from '../utils/errors.js';
import { maybeCrash } from '../utils/faults.js';
import { digestedTotal } from '../utils/metrics.js';

// What POST /v1/notifications answers: 'pending', or 'digested' (folded into
// an earlier notification, with its id). A notification's status at creation
// is one of those two and 'digested' never changes, so a replay can rebuild
// the exact original response from the row.
const acceptedResponse = (n) =>
  n.status === 'digested'
    ? { id: n.id, status: 'digested', digestedInto: n.digest_parent_id }
    : { id: n.id, status: 'pending' };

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
    // Throws 422 if a variable is missing. With a digest the template may use
    // {{digestCount}} / {{digestItems}}, so check it with sample values.
    const data = input.digestWindowSec
      ? { ...input.data, digestCount: 1, digestItems: [input.data] }
      : input.data;
    renderTemplate(template, data);
  }
}

async function createOnce(tenantId, input, idempotencyKey, requestHash) {
  await validateChannels(tenantId, input);

  // Our id, chosen up front so the digest store can point at it.
  const id = randomUUID();
  const digestRef = {
    tenantId,
    externalUserId: input.user.id,
    category: input.category,
    notificationId: id,
  };
  const digest = input.digestWindowSec
    ? await joinDigest({ ...digestRef, windowSec: input.digestWindowSec })
    : { role: 'single' };
  const isMember = digest.role === 'member';

  // A leader is routed when its window closes, so members can join it first.
  const routeAt =
    digest.role === 'leader'
      ? new Date(Date.now() + input.digestWindowSec * 1000 + DIGEST_GRACE_MS).toISOString()
      : (input.scheduledAt ?? null);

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
        id,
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
        status: isMember ? 'digested' : 'pending',
        digestWindowSec: input.digestWindowSec,
        digestParentId: isMember ? digest.leaderId : null,
      });

      // A digest member is never sent on its own: no outbox row.
      if (isMember) return created;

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
          scheduledAt: routeAt,
        },
        PRIORITY_RANK[input.priority],
      );
      return created;
    });
  } catch (err) {
    if (digest.role === 'leader') await releaseDigest(digestRef);
    // 23505 = unique_violation on (tenant_id, idempotency_key).
    // Another request with this key already committed (Redis didn't know).
    // The database is the source of truth: return the existing notification.
    if (err.code === '23505' && err.constraint === 'notifications_tenant_idempotency_key') {
      const existing = await findNotificationByIdempotencyKey(tenantId, idempotencyKey);
      assertSameRequest(existing.request_hash, requestHash);
      return { response: acceptedResponse(existing), replayed: true };
    }
    throw err;
  }

  // Once the transaction has committed, the outbox row guarantees the job is
  // published, even if this process dies right here (this fault point).
  maybeCrash('after_db_commit');

  if (isMember) digestedTotal.inc();
  return { response: acceptedResponse(notification), replayed: false };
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
    // Digest: a member points at its leader; a routed leader has the count.
    digestedInto: n.digest_parent_id,
    digestCount: n.digest?.count ?? null,
    deliveries: n.deliveries,
  };
}
