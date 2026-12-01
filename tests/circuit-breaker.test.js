import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { setupTestApp, uniqueEmail, mailhogMessagesTo, waitFor } from './helpers.js';
import { CircuitBreaker, CircuitOpenError, STATES } from '../src/utils/circuitBreaker.js';
import { processDelivery } from '../src/workers/processDelivery.js';
import { createDeliveryWorkers, closeWorkers } from '../src/workers/createWorkers.js';
import { providers, resetAllMockModes } from '../src/services/providers/index.js';
import { getBreaker, resetBreakers } from '../src/services/providers/breakers.js';
import { register } from '../src/utils/metrics.js';
import { config } from '../src/utils/config.js';

describe('CircuitBreaker (unit)', () => {
  // A fake clock, so "wait for the cooldown" takes no real time.
  function setup({ failureThreshold = 3, resetTimeoutMs = 1000 } = {}) {
    let now = 0;
    const transitions = [];
    const breaker = new CircuitBreaker({
      name: 'test',
      failureThreshold,
      resetTimeoutMs,
      now: () => now,
      onStateChange: (from, to) => transitions.push(`${from}->${to}`),
    });
    return { breaker, transitions, advance: (ms) => (now += ms) };
  }
  const ok = () => Promise.resolve('ok');
  const boom = () => Promise.reject(new Error('provider down'));

  it('stays closed while calls succeed, and passes results through', async () => {
    const { breaker } = setup();
    expect(await breaker.exec(ok)).toBe('ok');
    expect(breaker.state).toBe(STATES.CLOSED);
  });

  it('opens after N consecutive failures', async () => {
    const { breaker, transitions } = setup({ failureThreshold: 3 });
    for (let i = 0; i < 2; i++) await expect(breaker.exec(boom)).rejects.toThrow('provider down');
    expect(breaker.state).toBe(STATES.CLOSED);

    await expect(breaker.exec(boom)).rejects.toThrow('provider down');
    expect(breaker.state).toBe(STATES.OPEN);
    expect(transitions).toEqual(['closed->open']);
  });

  it('a success resets the failure count (failures must be consecutive)', async () => {
    const { breaker } = setup({ failureThreshold: 3 });
    await expect(breaker.exec(boom)).rejects.toThrow();
    await expect(breaker.exec(boom)).rejects.toThrow();
    await breaker.exec(ok);
    await expect(breaker.exec(boom)).rejects.toThrow();
    expect(breaker.state).toBe(STATES.CLOSED);
  });

  it('while open, fails fast WITHOUT calling the provider', async () => {
    const { breaker } = setup({ failureThreshold: 1 });
    await expect(breaker.exec(boom)).rejects.toThrow();

    let calls = 0;
    const counted = () => {
      calls++;
      return ok();
    };
    await expect(breaker.exec(counted)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls).toBe(0);
  });

  it('after the cooldown, lets ONE trial through; success closes it', async () => {
    const { breaker, transitions, advance } = setup({ failureThreshold: 1, resetTimeoutMs: 1000 });
    await expect(breaker.exec(boom)).rejects.toThrow();

    advance(999);
    await expect(breaker.exec(ok)).rejects.toBeInstanceOf(CircuitOpenError); // still cooling down

    advance(1);
    let release;
    const slowTrial = () => new Promise((r) => (release = () => r('ok')));
    const trial = breaker.exec(slowTrial);
    expect(breaker.state).toBe(STATES.HALF_OPEN);
    // A second call during the trial is rejected: only one probe at a time.
    await expect(breaker.exec(ok)).rejects.toBeInstanceOf(CircuitOpenError);

    release();
    expect(await trial).toBe('ok');
    expect(breaker.state).toBe(STATES.CLOSED);
    expect(transitions).toEqual(['closed->open', 'open->half_open', 'half_open->closed']);
  });

  it('a failed trial re-opens it for another full cooldown', async () => {
    const { breaker, advance } = setup({ failureThreshold: 1, resetTimeoutMs: 1000 });
    await expect(breaker.exec(boom)).rejects.toThrow();
    advance(1000);

    await expect(breaker.exec(boom)).rejects.toThrow('provider down'); // the trial
    expect(breaker.state).toBe(STATES.OPEN);

    advance(500);
    await expect(breaker.exec(ok)).rejects.toBeInstanceOf(CircuitOpenError);
    advance(500);
    expect(await breaker.exec(ok)).toBe('ok');
  });
});

describe('Circuit breaker + fallback provider (email)', () => {
  let t;
  let apiKey;

  beforeAll(async () => {
    t = await setupTestApp();
    ({ apiKey } = await t.newTenantWithTemplate('Breaker Tenant'));
  });
  afterEach(async () => {
    await resetAllMockModes();
    resetBreakers();
  });
  afterAll(() => t.close());

  async function newEmailDelivery() {
    const to = uniqueEmail('cb');
    const { body } = await t.sendNotification(apiKey, {
      user: { id: `cb-${to}`, email: to },
      template: 'order_confirmed',
      data: { name: 'Asha', orderId: 'CB-1' },
    });
    const { email } = await t.route(apiKey, body.id);
    return { deliveryId: email.id, notificationId: body.id, to };
  }

  it('does NOT fail over on a single failure (the outcome could be ambiguous)', async () => {
    await providers.email.setMode({ mode: 'fail' });
    const { deliveryId, to } = await newEmailDelivery();

    await expect(processDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow(/mode=fail/);
    expect(getBreaker('mock-email').state).toBe(STATES.CLOSED); // 1 of 3
    expect(await mailhogMessagesTo(to)).toHaveLength(0); // backup NOT tried
  });

  it('once the primary circuit opens, sends go to the backup provider', async () => {
    await providers.email.setMode({ mode: 'fail' });

    // Trip the breaker: CB_FAILURE_THRESHOLD (3 in tests) real failures.
    for (let i = 0; i < config.CB_FAILURE_THRESHOLD; i++) {
      const { deliveryId } = await newEmailDelivery();
      await expect(processDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow();
    }
    expect(getBreaker('mock-email').state).toBe(STATES.OPEN);

    const { deliveryId, notificationId, to } = await newEmailDelivery();
    expect(await processDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).toEqual({
      outcome: 'sent',
      provider: 'mock-email-backup',
    });

    const n = await t.getNotification(apiKey, notificationId);
    expect(n.deliveries[0]).toMatchObject({ status: 'sent', provider: 'mock-email-backup' });
    const [mail] = await mailhogMessagesTo(to);
    expect(mail.Content.Headers['X-Pingflow-Provider']?.[0] ?? mail.Content.Headers['X-PingFlow-Provider']?.[0]).toBe('backup');

    const metrics = await register.metrics();
    expect(metrics).toMatch(/pingflow_circuit_breaker_state\{provider="mock-email"\} 2/);
    expect(metrics).toMatch(/pingflow_provider_failovers_total\{channel="email",from="mock-email",to="mock-email-backup"\} 1/);
  });

  it('after the cooldown, a healthy primary is used again (half-open -> closed)', async () => {
    await providers.email.setMode({ mode: 'fail' });
    for (let i = 0; i < config.CB_FAILURE_THRESHOLD; i++) {
      const { deliveryId } = await newEmailDelivery();
      await expect(processDelivery(deliveryId, { attempt: 1, maxAttempts: 5 })).rejects.toThrow();
    }
    await providers.email.setMode({ mode: 'normal' }); // primary recovers

    await new Promise((r) => setTimeout(r, config.CB_RESET_TIMEOUT_MS + 50));
    const { deliveryId } = await newEmailDelivery();
    expect(await processDelivery(deliveryId)).toEqual({ outcome: 'sent', provider: 'mock-email' });
    expect(getBreaker('mock-email').state).toBe(STATES.CLOSED);
  });

  it('end to end with the real worker: primary down, every email still arrives via backup', async () => {
    await providers.email.setMode({ mode: 'fail' });
    const sent = [];
    for (let i = 0; i < 4; i++) sent.push(await newEmailDelivery());

    const workers = createDeliveryWorkers({ channels: ['email'], concurrency: 1 });
    try {
      for (const { notificationId } of sent) {
        await waitFor(async () => (await t.getNotification(apiKey, notificationId)).status === 'completed');
      }
    } finally {
      await closeWorkers(workers);
    }
    const providersUsed = [];
    for (const { notificationId } of sent) {
      providersUsed.push((await t.getNotification(apiKey, notificationId)).deliveries[0].provider);
    }
    expect(providersUsed.every((p) => p === 'mock-email-backup')).toBe(true);
  });
});
