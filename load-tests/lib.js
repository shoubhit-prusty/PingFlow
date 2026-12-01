// Shared helpers for the k6 scripts. (k6 runs its own JavaScript engine, not
// Node: no npm packages here, only k6 modules.)

export const BASE_URL = (__ENV.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
export const WS_URL = BASE_URL.replace(/^http/, 'ws');
export const API_KEY = __ENV.API_KEY;
export const ADMIN_TOKEN = __ENV.ADMIN_TOKEN || 'dev-admin-token-change-me';
export const WORKER_METRICS_URL = __ENV.WORKER_METRICS_URL || 'http://localhost:9101/metrics';
export const TARGET = __ENV.TARGET || 'local'; // 'local' (1 API) or 'cluster' (2 APIs + nginx)

if (!API_KEY) throw new Error('API_KEY is required (load-tests/run.ps1 sets it)');

export function apiHeaders(extra = {}) {
  return { 'Content-Type': 'application/json', 'X-API-Key': API_KEY, ...extra };
}

// Unique per request, so the idempotency layer never treats load as retries.
export function idempotencyKey(prefix) {
  return `${prefix}-${__VU}-${__ITER}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * handleSummary helper: writes the full k6 result to results/<name>.json (the
 * summary script reads these) and prints a short summary instead of k6's
 * default text (which needs an online library).
 */
export function writeSummary(name, data, lines) {
  const result = {
    test: name,
    target: TARGET,
    baseUrl: BASE_URL,
    finishedAt: new Date().toISOString(),
    metrics: data.metrics,
  };
  return {
    [`results/${name}.json`]: JSON.stringify(result, null, 2),
    stdout: `\n=== ${name} (${TARGET}) ===\n${lines.join('\n')}\nSaved results/${name}.json\n`,
  };
}

// "p(95)=12.3ms" style formatting for the printed summary.
export function fmtTrend(metric, unit = 'ms') {
  if (!metric) return 'n/a';
  const v = metric.values;
  const f = (x) => (x === undefined ? '-' : `${x.toFixed(1)}${unit}`);
  return `avg=${f(v.avg)} p50=${f(v.med)} p95=${f(v['p(95)'])} p99=${f(v['p(99)'])} max=${f(v.max)}`;
}

// Parse one Prometheus counter/gauge value (sum of all series matching).
export function promValue(text, name, labelFilter = {}) {
  let total = 0;
  for (const line of text.split('\n')) {
    if (!line.startsWith(name)) continue;
    const match = line.match(/^([a-z_]+)(\{[^}]*\})?\s+([0-9.eE+-]+)/);
    if (!match || match[1] !== name) continue;
    const labels = match[2] || '';
    if (Object.entries(labelFilter).every(([k, val]) => labels.includes(`${k}="${val}"`))) {
      total += Number(match[3]);
    }
  }
  return total;
}
