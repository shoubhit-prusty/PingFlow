// Short-lived, signed tokens that let a BROWSER open a WebSocket for one user.
//
// Why not the API key? The API key belongs to the tenant's backend and can
// act for every user of that tenant. It must never reach a browser. Instead
// the tenant's backend asks POST /v1/users/:id/realtime-token and hands the
// result to its logged-in user.
//
// Format (a tiny JWT-like token):  base64url(JSON claims) . base64url(HMAC-SHA256)
// Claims: tid (tenant id), uid (our user id), sub (tenant's user id), exp (unix s)
//
// It goes in the WebSocket URL (?token=...), because browsers can't set
// headers on a WebSocket. URLs can end up in logs, which is why the token is
// short-lived (REALTIME_TOKEN_TTL_S) and only allows reading one user's inbox.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../utils/config.js';

const sign = (data) =>
  createHmac('sha256', config.REALTIME_TOKEN_SECRET).update(data).digest('base64url');

export function createRealtimeToken({ tenantId, userId, externalId }, now = Date.now()) {
  const exp = Math.floor(now / 1000) + config.REALTIME_TOKEN_TTL_S;
  const payload = Buffer.from(
    JSON.stringify({ tid: tenantId, uid: userId, sub: externalId, exp }),
  ).toString('base64url');
  return { token: `${payload}.${sign(payload)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

// Returns the claims, or null for anything invalid (bad shape, bad signature,
// expired). Callers never learn WHY a token failed: no hints for attackers.
export function verifyRealtimeToken(token, now = Date.now()) {
  if (typeof token !== 'string') return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;

  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  // Constant-time compare, so response timing doesn't leak the signature.
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) return null;
  return claims;
}
