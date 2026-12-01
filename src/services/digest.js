// Digest / dedup window.
//
// Problem: "Ravi liked your photo" x 30 in five minutes = 30 pings. Users
// mute apps that do that.
//
// With digestWindowSec on a request, notifications for the same
// (tenant, user, category) inside the window are combined:
//   - the FIRST one becomes the leader. Its routing is delayed until the
//     window closes (+ a small grace period).
//   - later ones become members: saved with status 'digested' and a pointer
//     to the leader, and never sent on their own.
//   - when the leader is routed, the router counts its members and the
//     template gets {{digestCount}} and {{digestItems}}:
//     "You have {{digestCount}} new likes".
//
// Who is the leader is decided by ONE atomic Redis command:
//   SET key <myId> NX PX <window> GET
// NX: only set if missing. GET: return the old value. So exactly one request
// gets null back (leader); every other one gets the leader's id. Two requests
// arriving in the same millisecond can't both become leaders.

import { redis } from '../cache/redis.js';
import { config } from '../utils/config.js';
import { logger } from '../utils/logger.js';

// Members get a moment to commit before the leader counts them.
export const DIGEST_GRACE_MS = 2000;

const keyFor = (tenantId, externalUserId, category) =>
  `${config.QUEUE_PREFIX}:digest:${tenantId}:${externalUserId}:${category}`;

/**
 * Returns { role: 'leader' } or { role: 'member', leaderId }.
 * If Redis is down: send on its own (better an extra ping than a lost one).
 */
export async function joinDigest({ tenantId, externalUserId, category, notificationId, windowSec }) {
  try {
    const existing = await redis.set(
      keyFor(tenantId, externalUserId, category),
      notificationId,
      'PX',
      windowSec * 1000,
      'NX',
      'GET',
    );
    return existing ? { role: 'member', leaderId: existing } : { role: 'leader' };
  } catch (err) {
    logger.warn({ err: err.message }, 'Digest store unavailable, sending without digest');
    return { role: 'single' };
  }
}

// If the leader's transaction fails, release the window so the next request
// can lead (only if the key still points at us).
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

export async function releaseDigest({ tenantId, externalUserId, category, notificationId }) {
  await redis
    .eval(RELEASE, 1, keyFor(tenantId, externalUserId, category), notificationId)
    .catch(() => {});
}
