// (1) POST /v1/notifications throughput and latency.
//
// Open model: a FIXED arrival rate (RATE requests/s) regardless of how fast
// the server answers. A closed model (N users in a loop) slows down when the
// server slows down and hides latency problems ("coordinated omission").
//
//   RATE      requests per second   (default 100)
//   DURATION  test length           (default 30s)
//
// Measures the API only: accepting = validate + idempotency + one
// transaction. Delivery happens afterwards in the workers.

import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, apiHeaders, idempotencyKey, writeSummary, fmtTrend } from './lib.js';

const RATE = Number(__ENV.RATE || 100);
const DURATION = __ENV.DURATION || '30s';

const accepted = new Counter('notifications_accepted');

export const options = {
  scenarios: {
    send: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: Math.min(RATE, 200),
      maxVUs: 1000,
    },
  },
  thresholds: {
    // Named so the per-endpoint numbers appear in the results.
    'http_req_duration{name:create}': ['p(95)<1000'],
    http_req_failed: ['rate<0.01'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const n = __ITER % 1000;
  const res = http.post(
    `${BASE_URL}/v1/notifications`,
    JSON.stringify({
      user: { id: `lt-user-${n}`, phone: `+9190${String(n).padStart(8, '0')}` },
      channels: ['sms'],
      template: 'lt_sms',
      data: { n: String(__ITER) },
      category: 'load_test',
    }),
    { headers: apiHeaders({ 'Idempotency-Key': idempotencyKey('lt') }), tags: { name: 'create' } },
  );
  if (check(res, { 'status is 202': (r) => r.status === 202 })) accepted.add(1);
}

export function handleSummary(data) {
  const m = data.metrics;
  return writeSummary('throughput', data, [
    `target rate:   ${RATE}/s for ${DURATION}`,
    `requests:      ${m.http_reqs.values.count} (${m.http_reqs.values.rate.toFixed(1)}/s achieved)`,
    `accepted 202:  ${m.notifications_accepted ? m.notifications_accepted.values.count : 0}`,
    `failed:        ${(m.http_req_failed.values.rate * 100).toFixed(2)}%`,
    `latency:       ${fmtTrend(m['http_req_duration{name:create}'])}`,
    `dropped iters: ${m.dropped_iterations ? m.dropped_iterations.values.count : 0} (k6 could not keep up the rate)`,
  ]);
}
