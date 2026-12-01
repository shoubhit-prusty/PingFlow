// Providers per channel. Every provider has the same shape:
//   { key, name, channel, send({ to, subject, body, messageId, signal }), getMode, setMode, resetMode }
// so the delivery worker never needs to know which channel it's handling.
//
// Each channel has a CHAIN: the first provider is the primary, the rest are
// fallbacks used while the primary's circuit breaker is open. Email has a
// backup (in real life: SES primary, SendGrid backup).

import { setTimeout as sleep } from 'node:timers/promises';
import { createMockProvider, recordSent } from './mock.js';
import { sendEmail } from '../mailer.js';
import { insertInboxItem } from '../../db/inbox.js';
import { publishToUser } from '../../realtime/hub.js';
import { config } from '../../utils/config.js';

// Where a "sent" email goes: SMTP (MailHog) normally; with EMAIL_TRANSPORT=store
// (hosts without an SMTP server, e.g. a free PaaS) it's kept in Redis like SMS.
function deliverEmail(provider, mail) {
  if (config.EMAIL_TRANSPORT === 'store') {
    return recordSent('email', {
      provider,
      to: mail.to,
      subject: mail.subject,
      messageId: mail.messageId,
    });
  }
  return sendEmail(mail);
}

const email = createMockProvider({
  channel: 'email',
  // Healthy path: real SMTP to MailHog. A stable Message-ID per delivery lets
  // a receiver recognise a resend after a crash.
  deliver: ({ to, subject, body, messageId }) =>
    deliverEmail('primary', { to, subject, html: body, messageId: `<${messageId}@pingflow.local>` }),
});

// Backup email provider. Also MailHog locally, but marked so you can see in
// MailHog which provider delivered an email. Same Message-ID as the primary
// would use, so a receiver can still spot a duplicate across providers.
const emailBackup = createMockProvider({
  channel: 'email',
  key: 'email_backup',
  name: 'mock-email-backup',
  deliver: ({ to, subject, body, messageId }) =>
    deliverEmail('backup', {
      to,
      subject,
      html: body,
      messageId: `<${messageId}@pingflow.local>`,
      from: 'PingFlow (backup provider) <no-reply@pingflow.local>',
      headers: { 'X-PingFlow-Provider': 'backup' },
    }),
});

const sms = createMockProvider({
  channel: 'sms',
  deliver: async ({ to, body, messageId, signal }) => {
    await sleep(config.MOCK_SMS_LATENCY_MS, undefined, { signal }); // "network call"
    await recordSent('sms', { to, body, messageId });
  },
});

const push = createMockProvider({
  channel: 'push',
  deliver: async ({ to, subject, body, messageId, signal }) => {
    await sleep(config.MOCK_PUSH_LATENCY_MS, undefined, { signal });
    await recordSent('push', { to, title: subject, body, messageId });
  },
});

// In-app: our own "provider". 1) write the inbox row (the source of truth),
// 2) publish a real-time event. Order matters: a client that connects in
// between finds the item in the table; one already connected gets it live.
// If publishing fails, the job is retried; the insert is idempotent and only
// a NEW item is published, so the user never sees it twice.
const inApp = createMockProvider({
  channel: 'in_app',
  name: 'inbox',
  deliver: async ({ to: userId, subject, body, notificationId, category }) => {
    const { item, inserted } = await insertInboxItem({
      userId,
      notificationId,
      category,
      title: subject,
      body,
    });
    if (inserted) await publishToUser(userId, { type: 'notification', item });
  },
});

// Every provider by its key (used by the admin chaos switch).
export const providers = { email, email_backup: emailBackup, sms, push, in_app: inApp };

// Primary first, then fallbacks.
const chains = { email: [email, emailBackup], sms: [sms], push: [push], in_app: [inApp] };

export function getProviderChain(channel) {
  const chain = chains[channel];
  if (!chain) throw new Error(`No provider for channel "${channel}"`);
  return chain;
}

export function getProvider(key) {
  const provider = providers[key];
  if (!provider) throw new Error(`No provider "${key}"`);
  return provider;
}

export async function resetAllMockModes() {
  await Promise.all(Object.values(providers).map((p) => p.resetMode()));
}
