import { withTransaction } from '../db/pool.js';
import { findUser, upsertUser } from '../db/users.js';
import { listInboxPage, countUnread, setRead } from '../db/inbox.js';
import { createRealtimeToken } from '../realtime/token.js';
import { REALTIME_PATH } from '../realtime/server.js';
import { HttpError } from '../utils/errors.js';

async function requireUser(tenantId, externalId) {
  const user = await findUser(tenantId, externalId);
  if (!user) throw new HttpError(404, 'not_found', 'User not found');
  return user;
}

export async function getInbox(tenantId, externalId, { cursor, limit, unread }) {
  const user = await requireUser(tenantId, externalId);
  const [page, unreadCount] = await Promise.all([
    listInboxPage(user.id, { cursor, limit, unreadOnly: unread }),
    countUnread(user.id),
  ]);
  return { data: page.items, nextCursor: page.nextCursor, unreadCount };
}

export async function markRead(tenantId, externalId, itemId, read) {
  const user = await requireUser(tenantId, externalId);
  const item = await setRead(user.id, itemId, read);
  if (!item) throw new HttpError(404, 'not_found', 'Inbox item not found');
  return item;
}

// Issued to the tenant's BACKEND (API key auth), which passes it to its
// logged-in user's browser. Creates the user on first use, so a user can
// connect before their first notification exists.
export async function issueRealtimeToken(tenantId, externalId) {
  const user = await withTransaction((client) => upsertUser(client, tenantId, { externalId }));
  const { token, expiresAt } = createRealtimeToken({
    tenantId,
    userId: user.id,
    externalId,
  });
  return { token, expiresAt, path: `${REALTIME_PATH}?token=${token}` };
}
