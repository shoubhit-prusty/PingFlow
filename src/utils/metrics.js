// Prometheus metrics (prom-client).
//
// Each process (API, workers) keeps its own registry and serves it at
// /metrics; Prometheus scrapes every process and adds an `instance` label.
// Counters therefore live where the event happens: deliveries in workers,
// HTTP and WebSocket numbers in the API.
//
// Label rule: only labels with a small, fixed set of values (channel,
// provider, status, route template). Never ids: one label value per tenant or
// user would create a new time series each, and can take Prometheus down.

import client from 'prom-client';

export const register = new client.Registry();
client.collectDefaultMetrics({ register, prefix: 'pingflow_' }); // CPU, memory, event loop

export const deliveriesTotal = new client.Counter({
  name: 'pingflow_deliveries_total',
  help: 'Delivery outcomes: sent, retry (attempt failed, will retry), failed (final), skipped',
  labelNames: ['channel', 'provider', 'status'],
  registers: [register],
});

export const deliveryLatency = new client.Histogram({
  name: 'pingflow_delivery_latency_seconds',
  help: 'From when a delivery became due (created / scheduled / quiet hours end) to sent',
  labelNames: ['channel', 'priority'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300],
  registers: [register],
});

export const providerRequestDuration = new client.Histogram({
  name: 'pingflow_provider_request_seconds',
  help: 'Time spent in one provider call',
  labelNames: ['provider', 'outcome'],
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register],
});

export const circuitState = new client.Gauge({
  name: 'pingflow_circuit_breaker_state',
  help: 'Circuit breaker state per provider: 0 closed, 1 half-open, 2 open',
  labelNames: ['provider'],
  registers: [register],
});

export const circuitTransitions = new client.Counter({
  name: 'pingflow_circuit_breaker_transitions_total',
  help: 'Circuit breaker state changes',
  labelNames: ['provider', 'to'],
  registers: [register],
});

export const failoversTotal = new client.Counter({
  name: 'pingflow_provider_failovers_total',
  help: 'Sends that skipped a provider with an open circuit and used the next one',
  labelNames: ['channel', 'from', 'to'],
  registers: [register],
});

export const rateLimitedTotal = new client.Counter({
  name: 'pingflow_rate_limited_requests_total',
  help: 'Requests rejected with 429 by the per-tenant rate limiter',
  registers: [register],
});

export const digestedTotal = new client.Counter({
  name: 'pingflow_notifications_digested_total',
  help: 'Notifications folded into an existing digest instead of being sent on their own',
  registers: [register],
});

export const httpRequestDuration = new client.Histogram({
  name: 'pingflow_http_request_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [register],
});

// Gauges whose value is READ at scrape time (collect) are registered by the
// process that owns the data: see registerApiGauges().
export function registerApiGauges({ socketCount, queueCounts }) {
  new client.Gauge({
    name: 'pingflow_websocket_connections',
    help: 'Open WebSocket connections on this instance',
    registers: [register],
    collect() {
      this.set(socketCount());
    },
  });

  new client.Gauge({
    name: 'pingflow_queue_jobs',
    help: 'Jobs per queue and state (waiting, delayed, active, failed)',
    labelNames: ['queue', 'state'],
    registers: [register],
    async collect() {
      for (const [queue, counts] of Object.entries(await queueCounts())) {
        for (const [state, value] of Object.entries(counts)) this.set({ queue, state }, value);
      }
    },
  });
}
