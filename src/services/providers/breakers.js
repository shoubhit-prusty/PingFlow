import { CircuitBreaker, STATES } from '../../utils/circuitBreaker.js';
import { circuitState, circuitTransitions } from '../../utils/metrics.js';
import { config } from '../../utils/config.js';
import { logger } from '../../utils/logger.js';

const STATE_VALUE = { [STATES.CLOSED]: 0, [STATES.HALF_OPEN]: 1, [STATES.OPEN]: 2 };
const breakers = new Map();

// One breaker per provider, created on first use (per process).
export function getBreaker(providerName) {
  if (!breakers.has(providerName)) {
    circuitState.set({ provider: providerName }, 0);
    breakers.set(
      providerName,
      new CircuitBreaker({
        name: providerName,
        failureThreshold: config.CB_FAILURE_THRESHOLD,
        resetTimeoutMs: config.CB_RESET_TIMEOUT_MS,
        onStateChange: (from, to) => {
          circuitState.set({ provider: providerName }, STATE_VALUE[to]);
          circuitTransitions.inc({ provider: providerName, to });
          const log = to === STATES.OPEN ? logger.warn.bind(logger) : logger.info.bind(logger);
          log({ provider: providerName, from, to }, 'Circuit breaker state change');
        },
      }),
    );
  }
  return breakers.get(providerName);
}

// For tests: forget all breakers (back to closed).
export function resetBreakers() {
  breakers.clear();
  circuitState.reset();
}
