// (3) Provider failure mid-run.
//
// Sends email notifications at a steady rate. At FAIL_AT the primary email
// provider is switched to 100% failure through the admin endpoint. Questions:
//   - does the API stay fast? (it should: it never talks to providers)
//   - does the circuit breaker open and traffic move to the backup?
//   - how many deliveries fail for good? (ideally none)
//
// Requests are tagged phase=before / phase=after the switch. A separate
// observer scrapes the WORKER /metrics every 2s; numbers are deltas from the
// start of the test.
//
//   RATE      requests per second   (default 20)
//   DURATION  test length           (default 60s)
//   FAIL_AT   when to break primary (default 20s)

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Gauge } from 'k6/metrics';
import {
  BASE_URL,
  ADMIN_TOKEN,
  WORKER_METRICS_URL,
  apiHeaders,
  idempotencyKey,
  writeSummary,
  fmtTrend,
  promValue,
} from './lib.js';

const RATE = Number(__ENV.RATE || 20);
const DURATION = __ENV.DURATION || '60s';
const FAIL_AT = __ENV.FAIL_AT || '20s';
const FAIL_AT_MS = parseInt(FAIL_AT, 10) * 1000;

const sentPrimary = new Gauge('delivered_via_primary');
const sentBackup = new Gauge('delivered_via_backup');
const retries = new Gauge('delivery_retries');
const failedFinal = new Gauge('deliveries_failed_final');
const failovers = new Gauge('failovers');
const breakerState = new Gauge('primary_breaker_state'); // 0 closed, 1 half-open, 2 open

export const options = {
  scenarios: {
    send: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: Math.min(RATE, 100),
      maxVUs: 500,
    },
    chaos: {
      executor: 'shared-iterations',
      vus: 1,
      iterations: 1,
      startTime: FAIL_AT,
      exec: 'breakPrimary',
    },
    observer: {
      executor: 'constant-vus',
      vus: 1,
      duration: DURATION,
      exec: 'observe',
    },
  },
  thresholds: {
    'http_req_duration{phase:before}': ['p(95)<1000'],
    'http_req_duration{phase:after}': ['p(95)<1000'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function scrapeWorkers() {
  const res = http.get(WORKER_METRICS_URL, { tags: { name: 'scrape' } });
  if (res.status !== 200) return null;
  const t = res.body;
  return {
    primary: promValue(t, 'pingflow_deliveries_total', { provider: 'mock-email', status: 'sent' }),
    backup: promValue(t, 'pingflow_deliveries_total', { provider: 'mock-email-backup', status: 'sent' }),
    retries: promValue(t, 'pingflow_deliveries_total', { channel: 'email', status: 'retry' }),
    failed: promValue(t, 'pingflow_deliveries_total', { channel: 'email', status: 'failed' }),
    failovers: promValue(t, 'pingflow_provider_failovers_total', { channel: 'email' }),
    breaker: promValue(t, 'pingflow_circuit_breaker_state', { provider: 'mock-email' }),
  };
}

export function setup() {
  const baseline = scrapeWorkers();
  if (!baseline) throw new Error(`Worker metrics not reachable at ${WORKER_METRICS_URL}`);
  // Start from a healthy primary.
  http.del(`${BASE_URL}/admin/mock-provider/email`, null, { headers: { 'X-Admin-Token': ADMIN_TOKEN } });
  return { baseline, startedAt: Date.now() };
}

export default function ({ startedAt }) {
  const phase = Date.now() - startedAt < FAIL_AT_MS ? 'before' : 'after';
  const res = http.post(
    `${BASE_URL}/v1/notifications`,
    JSON.stringify({
      user: { id: `fail-user-${__ITER % 500}`, email: `fail-user-${__ITER % 500}@example.com` },
      template: 'lt_email',
      data: { n: String(__ITER) },
      category: 'load_test',
    }),
    { headers: apiHeaders({ 'Idempotency-Key': idempotencyKey('fail') }), tags: { name: 'create', phase } },
  );
  check(res, { 'status is 202': (r) => r.status === 202 });
}

export function breakPrimary() {
  const res = http.put(
    `${BASE_URL}/admin/mock-provider/email`,
    JSON.stringify({ mode: 'fail' }),
    { headers: { 'Content-Type': 'application/json', 'X-Admin-Token': ADMIN_TOKEN } },
  );
  check(res, { 'primary switched to fail': (r) => r.status === 200 });
  console.log(`[chaos] primary email provider set to 100% failure at ${FAIL_AT}`);
}

export function observe({ baseline }) {
  const now = scrapeWorkers();
  if (now) {
    sentPrimary.add(now.primary - baseline.primary);
    sentBackup.add(now.backup - baseline.backup);
    retries.add(now.retries - baseline.retries);
    failedFinal.add(now.failed - baseline.failed);
    failovers.add(now.failovers - baseline.failovers);
    breakerState.add(now.breaker);
  }
  sleep(2);
}

export function teardown() {
  // Leave the system healthy (also if the test was interrupted).
  http.del(`${BASE_URL}/admin/mock-provider/email`, null, { headers: { 'X-Admin-Token': ADMIN_TOKEN } });
}

export function handleSummary(data) {
  const m = data.metrics;
  const last = (name) => (m[name] ? m[name].values.value : 0);
  const max = (name) => (m[name] ? m[name].values.max : 0);
  return writeSummary('failure', data, [
    `rate ${RATE}/s for ${DURATION}, primary broken at ${FAIL_AT}`,
    `API latency before: ${fmtTrend(m['http_req_duration{phase:before}'])}`,
    `API latency after:  ${fmtTrend(m['http_req_duration{phase:after}'])}`,
    `delivered via primary: ${last('delivered_via_primary')}   via backup: ${last('delivered_via_backup')}`,
    `retries: ${last('delivery_retries')}   failed for good: ${last('deliveries_failed_final')}   failovers: ${last('failovers')}`,
    `primary breaker max state: ${max('primary_breaker_state')} (2 = opened)`,
    `(worker counters are sampled every 2s; deliveries still queued at the end are not counted)`,
  ]);
}
