import http from 'node:http';
import { register } from './metrics.js';
import { config } from './config.js';
import { logger } from './logger.js';

// Background processes (relay, router, delivery workers) have no HTTP server,
// so they get a tiny one that only serves GET /metrics for Prometheus.
// Returns an async close function (a no-op when port is 0).
export function startMetricsServer(port = config.WORKER_METRICS_PORT) {
  if (!port) return async () => {};

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/metrics') {
      res.writeHead(200, { 'content-type': register.contentType });
      res.end(await register.metrics());
    } else {
      res.writeHead(404).end();
    }
  });
  server.on('error', (err) =>
    logger.error({ err: err.message, port }, 'Metrics server failed (port in use? set WORKER_METRICS_PORT)'),
  );
  server.listen(port, () => logger.info({ port }, 'Metrics at /metrics'));

  return () => new Promise((resolve) => server.close(() => resolve()));
}
