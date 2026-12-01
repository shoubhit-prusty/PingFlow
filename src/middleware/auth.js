import { API_KEY_PREFIX, hashApiKey } from '../utils/apiKey.js';
import { findActiveTenantByKeyHash } from '../db/tenants.js';

function unauthorized(reply, message) {
  return reply.code(401).send({ error: 'unauthorized', message });
}

// Fastify onRequest hook. Reads X-API-Key, finds the tenant, and sets
// request.tenant for the route handlers. Any failure stops the request
// with 401 before the handler runs.
export async function authenticate(request, reply) {
  const apiKey = request.headers['x-api-key'];

  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    return unauthorized(reply, 'Missing X-API-Key header');
  }

  // Cheap check first: anything that isn't shaped like our keys can't be
  // valid, so don't spend a database query on it.
  if (!apiKey.startsWith(API_KEY_PREFIX)) {
    return unauthorized(reply, 'Invalid API key');
  }

  // We never compare plaintext keys. Hash what the client sent and look up
  // the hash. Same message for "unknown" and "revoked", so an attacker
  // can't learn which keys once existed.
  const tenant = await findActiveTenantByKeyHash(hashApiKey(apiKey));
  if (!tenant) {
    return unauthorized(reply, 'Invalid API key');
  }

  request.tenant = tenant;
}
