import { z } from 'zod';
import { parseOrThrow, HttpError } from '../utils/errors.js';
import { createNotification, getNotification } from '../services/notifications.js';
import { CHANNELS } from '../queue/queues.js';
import { config } from '../utils/config.js';

const MAX_SCHEDULE_AHEAD_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const createNotificationSchema = z.object({
  user: z.object({
    id: z.string().min(1).max(200), // the tenant's own user id
    // Contact details are optional per request: ones saved earlier are reused.
    email: z.email().optional(),
    phone: z
      .string()
      .regex(/^\+[1-9]\d{6,14}$/, 'use E.164 format, e.g. +919876543210')
      .optional(),
    pushToken: z.string().min(1).max(4096).optional(),
  }),
  channels: z
    .array(z.enum(CHANNELS))
    .min(1)
    .default(['email'])
    .refine((list) => new Set(list).size === list.length, 'channels must not repeat'),
  template: z.string().min(1).max(100),
  data: z.record(z.string(), z.unknown()).default({}),
  category: z.string().min(1).max(50).default('transactional'),
  // critical = OTP / security (skips quiet hours, own lane); bulk = marketing.
  priority: z.enum(['critical', 'high', 'normal', 'bulk']).default('normal'),
  scheduledAt: z.iso
    .datetime({ offset: true })
    .refine(
      (s) => new Date(s).getTime() - Date.now() <= MAX_SCHEDULE_AHEAD_MS,
      'can be at most 30 days ahead',
    )
    .optional(),
  // Combine notifications of the same user + category sent within this many
  // seconds into one. Template may use {{digestCount}} and {{digestItems}}.
  digestWindowSec: z.number().int().min(1).max(config.DIGEST_MAX_WINDOW_SEC).optional(),
})
  .refine((n) => !(n.digestWindowSec && n.priority === 'critical'), {
    message: 'critical notifications are never digested',
    path: ['digestWindowSec'],
  })
  .refine((n) => !(n.digestWindowSec && n.scheduledAt), {
    message: 'use either scheduledAt or digestWindowSec, not both',
    path: ['digestWindowSec'],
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
