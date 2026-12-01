import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from '../utils/config.js';
import { parseOrThrow } from '../utils/errors.js';
import { getProvider, providers } from '../services/providers/index.js';

// email, email_backup, sms, push, in_app
const paramsSchema = z.object({ provider: z.enum(Object.keys(providers)) });

const modeSchema = z.object({
  mode: z.enum(['normal', 'fail', 'flaky', 'slow']),
  failRate: z.number().min(0).max(1).optional(), // for 'flaky'
  delayMs: z.number().int().min(0).max(120000).optional(), // for 'slow'
});

// Constant-time comparison: a normal === stops at the first different
// character, and that timing difference can leak the token byte by byte.
function tokenMatches(given) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(config.ADMIN_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Admin routes for testing failure handling. Only registered when ADMIN_TOKEN
// is set and never in production (see app.js).
export async function adminRoutes(app) {
  app.addHook('onRequest', async (request, reply) => {
    if (!tokenMatches(request.headers['x-admin-token'])) {
      return reply
        .code(401)
        .send({ error: 'unauthorized', message: 'Invalid or missing X-Admin-Token' });
    }
  });

  const provider = (request) => getProvider(parseOrThrow(paramsSchema, request.params).provider);

  app.get('/mock-provider/:provider', (request) => provider(request).getMode());

  app.put('/mock-provider/:provider', (request) =>
    provider(request).setMode(parseOrThrow(modeSchema, request.body ?? {})),
  );

  app.delete('/mock-provider/:provider', (request) => provider(request).resetMode());
}
