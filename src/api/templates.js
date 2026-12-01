import { z } from 'zod';
import { parseOrThrow } from '../utils/errors.js';
import { createTemplate, getTemplates } from '../services/templates.js';

const createTemplateSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9_.-]+$/i, 'use letters, numbers, _ . - only'),
    channel: z.enum(['email', 'sms', 'push', 'in_app']).default('email'),
    subject: z.string().min(1).max(500).optional(),
    body: z.string().min(1).max(100_000),
  })
  .refine((t) => t.channel !== 'email' || t.subject, {
    message: 'subject is required for email templates',
    path: ['subject'],
  });

function toResponse(t) {
  return {
    id: t.id,
    name: t.name,
    channel: t.channel,
    subject: t.subject,
    body: t.body,
    createdAt: t.created_at,
  };
}

export async function templateRoutes(app) {
  app.post('/templates', async (request, reply) => {
    const input = parseOrThrow(createTemplateSchema, request.body ?? {});
    const template = await createTemplate(request.tenant.id, input);
    return reply.code(201).send(toResponse(template));
  });

  app.get('/templates', async (request) => {
    const templates = await getTemplates(request.tenant.id);
    return { data: templates.map(toResponse) };
  });
}
