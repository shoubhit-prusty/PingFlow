// Prints the latest k6 results (load-tests/results/*.json) as markdown tables,
// ready to paste into the README's "Measured results" section.
//
//   npm run results

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RESULTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'load-tests', 'results');

const ms = (v) => (v === undefined || v === null ? '-' : `${v.toFixed(1)} ms`);
const trend = (m) => m?.values ?? {};
const count = (m) => m?.values?.count ?? 0;
const gauge = (m) => m?.values?.value ?? 0;

let files;
try {
  files = (await readdir(RESULTS_DIR)).filter((f) => f.endsWith('.json'));
} catch {
  files = [];
}
if (files.length === 0) {
  console.log('No results yet. Run a load test first: .\\load-tests\\run.ps1 -Test all');
  process.exit(0);
}

const results = {};
for (const f of files) {
  const r = JSON.parse(await readFile(path.join(RESULTS_DIR, f), 'utf8'));
  results[r.test] = r;
}

const out = [];
const when = (r) => `${r.target}, ${r.finishedAt.slice(0, 16).replace('T', ' ')} UTC`;

if (results.throughput) {
  const r = results.throughput;
  const m = r.metrics;
  const lat = trend(m['http_req_duration{name:create}']);
  out.push(`### Throughput: POST /v1/notifications (${when(r)})`, '');
  out.push('| Requests | Achieved rate | Errors | p50 | p95 | p99 | max | Dropped |');
  out.push('|---|---|---|---|---|---|---|---|');
  out.push(
    `| ${count(m.http_reqs)} | ${m.http_reqs.values.rate.toFixed(1)}/s | ` +
      `${(m.http_req_failed.values.rate * 100).toFixed(2)}% | ${ms(lat.med)} | ${ms(lat['p(95)'])} | ` +
      `${ms(lat['p(99)'])} | ${ms(lat.max)} | ${count(m.dropped_iterations)} |`,
    '',
  );
}

if (results.websocket) {
  const r = results.websocket;
  const m = r.metrics;
  const e2e = trend(m.ws_e2e_latency);
  const conn = trend(m.ws_connecting);
  out.push(`### WebSocket end-to-end latency (${when(r)})`, '');
  out.push('| Sent | Received | e2e p50 | e2e p95 | e2e p99 | e2e max | connect p95 |');
  out.push('|---|---|---|---|---|---|---|');
  out.push(
    `| ${count(m.ws_notifications_sent)} | ${count(m.ws_notifications_received)} | ${ms(e2e.med)} | ` +
      `${ms(e2e['p(95)'])} | ${ms(e2e['p(99)'])} | ${ms(e2e.max)} | ${ms(conn['p(95)'])} |`,
    '',
  );
}

if (results.failure) {
  const r = results.failure;
  const m = r.metrics;
  const before = trend(m['http_req_duration{phase:before}']);
  const after = trend(m['http_req_duration{phase:after}']);
  out.push(`### Primary email provider fails mid-run (${when(r)})`, '');
  out.push('| API p95 before | API p95 after | Via primary | Via backup | Retries | Failed for good | Breaker opened |');
  out.push('|---|---|---|---|---|---|---|');
  out.push(
    `| ${ms(before['p(95)'])} | ${ms(after['p(95)'])} | ${gauge(m.delivered_via_primary)} | ` +
      `${gauge(m.delivered_via_backup)} | ${gauge(m.delivery_retries)} | ${gauge(m.deliveries_failed_final)} | ` +
      `${(m.primary_breaker_state?.values?.max ?? 0) >= 2 ? 'yes' : 'no'} |`,
    '',
  );
}

console.log(out.join('\n'));
