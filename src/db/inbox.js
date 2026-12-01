import { pool } from './pool.js';

const COLUMNS = 'seq, notification_id, category, title, body, read_at, created_at';

// The API shape of an inbox item. seq is the public id (and the cursor).
// pg returns BIGINT as a string; inbox ids stay far below 2^53, so Number is safe.
export const toItem = (row) => ({
  id: Number(row.seq),
  notificationId: row.notification_id,
  category: row.category,
  title: row.title,
  body: row.body,
  readAt: row.read_at,
  createdAt: row.created_at,
});

/**
 * Idempotent insert: inbox_notification_user_idx makes (notification, user)
 * unique, so a duplicate job doesn't create a second inbox item.
 * Returns { item, inserted } so the caller only publishes NEW items.
 */
export async function insertInboxItem({ userId, notificationId, category, title, body }) {
  const { rows } = await pool.query(
    `INSERT INTO inbox (user_id, notification_id, category, title, body)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (notification_id, user_id) DO NOTHING
     RETURNING ${COLUMNS}`,
    [userId, notificationId, category, title, body],
  );
  if (rows[0]) return { item: toItem(rows[0]), inserted: true };

  const existing = await pool.query(
    `SELECT ${COLUMNS} FROM inbox WHERE notification_id = $1 AND user_id = $2`,
    [notificationId, userId],
  );
  return { item: toItem(existing.rows[0]), inserted: false };
}

/**
 * One page, newest first, with KEYSET (cursor) pagination:
 *   WHERE user_id = $1 AND seq < $cursor ORDER BY seq DESC LIMIT n
 * The index (user_id, seq DESC) jumps straight to the cursor, so page 1 and
 * page 10,000 cost the same. OFFSET would read and throw away every earlier
 * row. We fetch limit + 1 rows to know whether another page exists.
 */
export async function listInboxPage(userId, { cursor, limit, unreadOnly }) {
  const params = [userId, limit + 1];
  let where = 'user_id = $1';
  if (cursor) {
    params.push(cursor);
    where += ` AND seq < $${params.length}`;
  }
  if (unreadOnly) where += ' AND read_at IS NULL'; // inbox_user_unread_idx

  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM inbox WHERE ${where} ORDER BY seq DESC LIMIT $2`,
    params,
  );
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map(toItem);
  return { items, nextCursor: hasMore ? items[items.length - 1].id : null };
}

// Reconnect replay: what the client missed, OLDEST first, capped.
//
// Known edge: seq values are handed out at INSERT, but transactions can
// COMMIT in a different order. If two items for the same user are written
// concurrently (seq 104 commits after 105) and the client disconnects in that
// instant having seen 105, "seq > 105" skips 104. It's rare (same user,
// concurrent in-app items, disconnect in a millisecond window); the fix is to
// replay from a little before lastSeenId and let the client drop ids it has.
export async function listInboxSince(userId, lastSeenId, limit) {
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM inbox WHERE user_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3`,
    [userId, lastSeenId, limit],
  );
  return rows.map(toItem);
}

export async function countUnread(userId) {
  const { rows } = await pool.query(
    'SELECT count(*)::int AS n FROM inbox WHERE user_id = $1 AND read_at IS NULL',
    [userId],
  );
  return rows[0].n;
}

// Scoped by user_id: a user can only change their own items.
export async function setRead(userId, seq, read) {
  const { rows } = await pool.query(
    `UPDATE inbox SET read_at = CASE WHEN $3 THEN COALESCE(read_at, now()) ELSE NULL END
      WHERE user_id = $1 AND seq = $2
      RETURNING ${COLUMNS}`,
    [userId, seq, read],
  );
  return rows[0] ? toItem(rows[0]) : null;
}
