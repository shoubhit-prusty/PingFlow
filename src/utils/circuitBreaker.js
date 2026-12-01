// A small circuit breaker.
//
//   CLOSED     normal. Count consecutive failures; at `failureThreshold`
//              trip to OPEN.
//   OPEN       don't call the provider at all: fail instantly with
//              CircuitOpenError. Saves our workers from waiting on timeouts
//              and gives a struggling provider room to recover.
//              After `resetTimeoutMs`, the next call moves to HALF_OPEN.
//   HALF_OPEN  let exactly ONE trial call through (others still fail fast).
//              Success -> CLOSED. Failure -> OPEN again for another cooldown.
//
// State lives in this process's memory: each worker process learns about a
// provider outage on its own, after a few failures. Sharing state through
// Redis would make all processes trip together, at the cost of a Redis call
// per send. For a handful of workers, per-process is simpler and enough.

export class CircuitOpenError extends Error {
  constructor(name) {
    super(`Circuit for ${name} is open`);
    this.name = 'CircuitOpenError';
  }
}

export const STATES = Object.freeze({ CLOSED: 'closed', OPEN: 'open', HALF_OPEN: 'half_open' });

export class CircuitBreaker {
  /**
   * @param {object} o
   * @param {string} o.name
   * @param {number} o.failureThreshold  consecutive failures that open the circuit
   * @param {number} o.resetTimeoutMs    cooldown before a trial call
   * @param {() => number} [o.now]       injectable clock, for tests
   * @param {(from, to) => void} [o.onStateChange]
   */
  constructor({ name, failureThreshold, resetTimeoutMs, now = Date.now, onStateChange }) {
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.now = now;
    this.onStateChange = onStateChange;
    this.state = STATES.CLOSED;
    this.failures = 0;
    this.openedAt = 0;
    this.trialInFlight = false;
  }

  // Can a call go through right now? (Also moves OPEN -> HALF_OPEN when the
  // cooldown has passed.)
  #admit() {
    if (this.state === STATES.CLOSED) return true;
    if (this.state === STATES.OPEN) {
      if (this.now() - this.openedAt < this.resetTimeoutMs) return false;
      this.#transition(STATES.HALF_OPEN);
    }
    // HALF_OPEN: one trial at a time.
    if (this.trialInFlight) return false;
    this.trialInFlight = true;
    return true;
  }

  async exec(fn) {
    if (!this.#admit()) throw new CircuitOpenError(this.name);
    try {
      const result = await fn();
      this.#onSuccess();
      return result;
    } catch (err) {
      this.#onFailure();
      throw err;
    }
  }

  #onSuccess() {
    this.trialInFlight = false;
    this.failures = 0;
    if (this.state !== STATES.CLOSED) this.#transition(STATES.CLOSED);
  }

  #onFailure() {
    this.trialInFlight = false;
    this.failures++;
    if (this.state === STATES.HALF_OPEN || this.failures >= this.failureThreshold) {
      this.openedAt = this.now();
      if (this.state !== STATES.OPEN) this.#transition(STATES.OPEN);
    }
  }

  #transition(to) {
    const from = this.state;
    this.state = to;
    this.onStateChange?.(from, to);
  }
}
