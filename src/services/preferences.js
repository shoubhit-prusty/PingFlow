import { withTransaction } from '../db/pool.js';
import {
  upsertUser,
  findUser,
  updateUserSchedule,
  replacePreferences,
  listPreferences,
} from '../db/users.js';
import { HttpError } from '../utils/errors.js';

const hhmm = (time) => (time ? time.slice(0, 5) : null); // '22:00:00' -> '22:00'

function toResponse(user, prefs) {
  return {
    userId: user.external_id,
    timezone: user.timezone,
    quietHours:
      user.quiet_hours_start && user.quiet_hours_end
        ? { start: hhmm(user.quiet_hours_start), end: hhmm(user.quiet_hours_end) }
        : null,
    channels: prefs,
  };
}

// PUT: replaces the user's whole preference set. Creates the user if the
// tenant hasn't sent us a notification for them yet (preferences often get
// saved at signup, before the first message).
export async function putPreferences(tenantId, externalId, input) {
  return withTransaction(async (client) => {
    const user = await upsertUser(client, tenantId, { externalId });
    await updateUserSchedule(client, user.id, {
      timezone: input.timezone,
      quietStart: input.quietHours?.start ?? null,
      quietEnd: input.quietHours?.end ?? null,
    });
    await replacePreferences(client, user.id, input.channels);
    return toResponse(
      {
        ...user,
        timezone: input.timezone,
        quiet_hours_start: input.quietHours?.start ?? null,
        quiet_hours_end: input.quietHours?.end ?? null,
      },
      [...input.channels].sort(
        (a, b) => a.category.localeCompare(b.category) || a.channel.localeCompare(b.channel),
      ),
    );
  });
}

export async function getPreferences(tenantId, externalId) {
  const user = await findUser(tenantId, externalId);
  if (!user) throw new HttpError(404, 'not_found', 'User not found');
  return toResponse(user, await listPreferences(user.id));
}
