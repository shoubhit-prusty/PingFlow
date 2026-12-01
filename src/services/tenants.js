import { generateApiKey, hashApiKey, apiKeyDisplayPrefix } from '../utils/apiKey.js';
import { insertTenant } from '../db/tenants.js';

// Creates a tenant and returns its plaintext API key.
// This is the ONLY moment the plaintext key exists on our side:
// only its hash is saved, so if the caller loses it, they need a new one.
export async function createTenant(name) {
  const apiKey = generateApiKey();
  const tenant = await insertTenant({
    name,
    apiKeyHash: hashApiKey(apiKey),
    apiKeyPrefix: apiKeyDisplayPrefix(apiKey),
  });
  return { tenant, apiKey };
}
