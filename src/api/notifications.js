import { z } from 'zod';
import { parseOrThrow, HttpError } from '../utils/errors.js';
import { createNotification, getNotification } from '../services/notifications.js';

const createNotificationSchema = z.object({
  user: z.object({
    id: z.string().min(1).max(200), // the tenant's own user id
    email: z.email(),
  }),
  template: z.string().min(1).max(100),
  data: z.record(z.string(), z.unknown()).default({}),
  category: z.string().min(1).max(50).default('transactional'),
  priority: z.enum(['critical', 'high', 'normal', 'low']).default('normal'),
});

// Required: "never send duplicates" can't be promised if clients may skip it.
const headersSchema = z.object({
  'idempotency-key': z
    .string({ error: 'Idempotency-Key header is required' })
    .min(1)
    .max(255),
});
const idSchema = z.uuid();

export async function notificationRoutes(app) {
  app.post('/notifications', async (request, reply) => {
    const input = parseOrThrow(createNotificationSchema, request.body ?? {});
    const { 'idempotency-key': idempotencyKey } = parseOrThrow(headersSchema, request.headers);

    const { response, replayed } = await createNotification(
      request.tenant.id,
      input,
      idempotencyKey,
    );

    // 202 Accepted: we've taken responsibility for it, but it isn't sent yet.
    // The client polls the Location URL to see what happened.
    // A retry gets the identical response, flagged so it can be told apart.
    return reply
      .code(202)
      .header('location', `/v1/notifications/${response.id}`)
      .header('idempotent-replayed', String(replayed))
      .send(response);
  });

  app.get('/notifications/:id', async (request) => {
    // A malformed id can't exist, so it's a 404, not a Postgres error.
    if (!idSchema.safeParse(request.params.id).success) {
      throw new HttpError(404, 'not_found', 'Notification not found');
    }
    return getNotification(request.tenant.id, request.params.id);
  });
}
