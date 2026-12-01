import { randomBytes, createHash } from 'node:crypto';

// All PingFlow keys start with this, so a leaked key is easy to recognise
// (and secret scanners can be taught to look for it).
export const API_KEY_PREFIX = 'pf_';

// 32 random bytes = 256 bits of entropy. Nobody can guess or brute-force this.
export function generateApiKey() {
  return API_KEY_PREFIX + randomBytes(32).toString('base64url');
}

// Why SHA-256 and not bcrypt?
// bcrypt is slow on purpose, to protect LOW-entropy secrets like passwords
// from guessing. Our keys are 256 random bits, so guessing is already
// impossible and a fast hash is enough. Fast matters here: this runs on
// every single API request. It's also unsalted, so the same key always gives
// the same hash, which lets us find the tenant with one indexed lookup.
export function hashApiKey(key) {
  return createHash('sha256').update(key).digest('hex');
}

// Safe-to-display start of the key, e.g. "pf_a1B2c3".
export function apiKeyDisplayPrefix(key) {
  return key.slice(0, 9);
}
