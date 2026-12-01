// One provider per channel. Every provider has the same shape:
//   { name, channel, send({ to, subject, body, messageId, signal }), getMode, setMode, resetMode }
// so the delivery worker never needs to know which channel it's handling.

import { setTimeout as sleep } from 'node:timers/promises';
import { createMockProvider, recordSent } from './mock.js';
import { sendEmail } from '../mailer.js';
import { insertInboxItem } from '../../db/inbox.js';
import { publishToUser } from '../../realtime/hub.js';
import { config } from '../../utils/config.js';

const email = createMockProvider({
  channel: 'email',
  // Healthy path: real SMTP to MailHog. A stable Message-ID per delivery lets
  // a receiver recognise a resend after a crash.
  deliver: ({ to, subject, body, messageId }) =>
    sendEmail({ to, subject, html: body, messageId: `<${messageId}@pingflow.local>` }),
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

export const providers = { email, sms, push, in_app: inApp };

export function getProvider(channel) {
  const provider = providers[channel];
  if (!provider) throw new Error(`No provider for channel "${channel}"`);
  return provider;
}

export async function resetAllMockModes() {
  await Promise.all(Object.values(providers).map((p) => p.resetMode()));
}
