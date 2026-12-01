// Exponential backoff with "equal jitter".
//
//   exponential = min(maxMs, baseMs * 2^(attempt - 1))     1s, 2s, 4s, 8s ...
//   delay       = exponential/2 + random(0, exponential/2)
//
// Why jitter: if 10,000 jobs fail at the same moment (provider outage), plain
// exponential backoff retries all 10,000 at the same moment again, a
// "thundering herd" that can knock the provider over again. Randomising each
// delay spreads the retries out.
//
// Why "equal" jitter (half fixed, half random) and not "full" jitter
// (random(0, exponential)): full jitter can pick ~0ms and retry instantly,
// which doesn't give a struggling provider any breathing room. Equal jitter
// always waits at least half the exponential delay.
//
// `random` is injectable so tests can make it deterministic.
export function backoffDelay(attemptsMade, { baseMs, maxMs, random = Math.random }) {
  const exponential = Math.min(maxMs, baseMs * 2 ** (attemptsMade - 1));
  const half = exponential / 2;
  return Math.round(half + random() * half);
}
