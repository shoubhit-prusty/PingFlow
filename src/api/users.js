import { z } from 'zod';
import { parseOrThrow } from '../utils/errors.js';
import { isValidTimezone } from '../utils/quietHours.js';
import { putPreferences, getPreferences } from '../services/preferences.js';
import { CHANNELS } from '../queue/queues.js';

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use 24h HH:MM, e.g. 22:00');

const preferencesSchema = z.object({
  timezone: z
    .string()
    .default('UTC')
    .refine(isValidTimezone, 'unknown IANA timezone, e.g. Asia/Kolkata'),
  quietHours: z
    .object({ start: time, end: time })
    .refine((q) => q.start !== q.end, 'start and end must differ')
    .nullable()
    .default(null),
  channels: z
    .array(
      z.object({
        channel: z.enum(CHANNELS),
        category: z.string().min(1).max(50),
        enabled: z.boolean(),
      }),
    )
    .max(100)
    .default([])
    .refine(
      (list) => new Set(list.map((p) => `${p.channel}:${p.category}`)).size === list.length,
      'each channel + category pair may appear only once',
    ),
});

// :id is the TENANT's user id (e.g. QuickBite's customer id), not ours.
const paramsSchema = z.object({ id: z.string().min(1).max(200) });

export async function userRoutes(app) {
  app.put('/users/:id/preferences', async (request) => {
    const { id } = parseOrThrow(paramsSchema, request.params);
    const input = parseOrThrow(preferencesSchema, request.body ?? {});
    return putPreferences(request.tenant.id, id, input);
  });

  app.get('/users/:id/preferences', async (request) => {
    const { id } = parseOrThrow(paramsSchema, request.params);
    return getPreferences(request.tenant.id, id);
  });
}
