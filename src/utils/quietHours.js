// Quiet hours: a daily window in the USER's local time (e.g. 22:00-08:00)
// when non-critical messages are held back until the window ends.

const MINUTES_PER_DAY = 24 * 60;

// "22:00" or "22:00:00" (Postgres TIME) -> minutes since midnight.
function toMinutes(time) {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

// Minutes since local midnight in `timezone`, including seconds as a fraction.
function localMinutes(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return get('hour') * 60 + get('minute') + get('second') / 60;
}

export function isValidTimezone(timezone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * How long to wait before sending, in ms. 0 when `now` is outside quiet hours
 * (or the user has none).
 *
 * Windows may cross midnight: 22:00-08:00 means "22:00 or later, OR before
 * 08:00". Known simplification: on a daylight-saving switch night the wait
 * can be off by the DST shift (an hour). Acceptable for "don't wake people".
 */
export function quietHoursDelayMs(now, { timezone, start, end }) {
  if (!start || !end) return 0;
  const s = toMinutes(start);
  const e = toMinutes(end);
  if (s === e) return 0;

  const t = localMinutes(now, timezone || 'UTC');
  const inside = s < e ? t >= s && t < e : t >= s || t < e;
  if (!inside) return 0;

  const minutesLeft = (e - t + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return Math.round(minutesLeft * 60 * 1000);
}
