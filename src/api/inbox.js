import { z } from 'zod';
import { parseOrThrow } from '../utils/errors.js';
import { getInbox, markRead, issueRealtimeToken } from '../services/inbox.js';

const userParams = z.object({ id: z.string().min(1).max(200) });
const itemParams = userParams.extend({ itemId: z.coerce.number().int().positive() });

const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  // The `nextCursor` from the previous page. Omit for the first page.
  cursor: z.coerce.number().int().positive().optional(),
  unread: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

const readBody = z.object({ read: z.boolean() });

export async function inboxRoutes(app) {
  // GET /v1/users/:id/inbox?limit=20&cursor=<nextCursor>&unread=true
  app.get('/users/:id/inbox', async (request) => {
    const { id } = parseOrThrow(userParams, request.params);
    return getInbox(request.tenant.id, id, parseOrThrow(pageQuery, request.query));
  });

  // PATCH /v1/users/:id/inbox/:itemId  { "read": true | false }
  app.patch('/users/:id/inbox/:itemId', async (request) => {
    const { id, itemId } = parseOrThrow(itemParams, request.params);
    const { read } = parseOrThrow(readBody, request.body ?? {});
    return markRead(request.tenant.id, id, itemId, read);
  });

  // POST /v1/users/:id/realtime-token -> short-lived token for the browser.
  app.post('/users/:id/realtime-token', async (request, reply) => {
    const { id } = parseOrThrow(userParams, request.params);
    return reply.code(201).send(await issueRealtimeToken(request.tenant.id, id));
  });
}
