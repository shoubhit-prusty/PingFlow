// (2) WebSocket end-to-end latency.
//
// Each virtual user connects a WebSocket as its own user, then every
// INTERVAL_MS sends ITSELF an in-app notification over HTTP whose body is the
// send timestamp. When the notification arrives on the socket:
//   latency = now - timestamp
// That is the FULL path: API -> outbox -> relay -> router -> in-app worker ->
// inbox row -> Redis Pub/Sub -> the API instance holding the socket -> client.
// Sender and receiver are the same k6 process, so there's no clock skew.
//
//   VUS          concurrent connected users (default 20)
//   DURATION     test length                 (default 30s)
//   INTERVAL_MS  time between sends per user (default 1000)

import http from 'k6/http';
import ws from 'k6/ws';
import { check } from 'k6';
import { Trend, Counter } from 'k6/metrics';
import { BASE_URL, WS_URL, apiHeaders, idempotencyKey, writeSummary, fmtTrend } from './lib.js';

const VUS = Number(__ENV.VUS || 20);
const DURATION = __ENV.DURATION || '30s';
const INTERVAL_MS = Number(__ENV.INTERVAL_MS || 1000);
const SESSION_MS = 20000; // reconnect every 20s (also exercises connect + replay)

const e2eLatency = new Trend('ws_e2e_latency', true);
const sent = new Counter('ws_notifications_sent');
const received = new Counter('ws_notifications_received');

export const options = {
  scenarios: {
    sockets: { executor: 'constant-vus', vus: VUS, duration: DURATION, gracefulStop: '25s' },
  },
  thresholds: {
    ws_e2e_latency: ['p(95)<2000'],
    ws_connecting: ['p(95)<1000'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const userId = `ws-lt-user-${__VU}`;
  // No body, so no JSON Content-Type: Fastify rejects an empty JSON body (400).
  const tokenRes = http.post(`${BASE_URL}/v1/users/${userId}/realtime-token`, null, {
    headers: { 'X-API-Key': apiHeaders()['X-API-Key'] },
    tags: { name: 'token' },
  });
  if (!check(tokenRes, { 'token 201': (r) => r.status === 201 })) {
    console.error(`token request failed: HTTP ${tokenRes.status} ${tokenRes.body}`);
    return;
  }
  const { path } = tokenRes.json();

  const res = ws.connect(`${WS_URL}${path}`, {}, (socket) => {
    socket.on('open', () => {
      socket.setInterval(() => {
        const r = http.post(
          `${BASE_URL}/v1/notifications`,
          JSON.stringify({
            user: { id: userId },
            channels: ['in_app'],
            template: 'lt_ws',
            data: { sentAt: String(Date.now()) },
            category: 'latency_probe',
            priority: 'high',
          }),
          { headers: apiHeaders({ 'Idempotency-Key': idempotencyKey('ws') }), tags: { name: 'send' } },
        );
        if (r.status === 202) sent.add(1);
      }, INTERVAL_MS);
    });

    socket.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type !== 'notification') return;
      const sentAt = Number(msg.item.body);
      if (sentAt) {
        e2eLatency.add(Date.now() - sentAt);
        received.add(1);
      }
    });

    socket.setTimeout(() => socket.close(), SESSION_MS);
  });
  check(res, { 'ws upgraded (101)': (r) => r && r.status === 101 });
}

export function handleSummary(data) {
  const m = data.metrics;
  const s = m.ws_notifications_sent ? m.ws_notifications_sent.values.count : 0;
  const r = m.ws_notifications_received ? m.ws_notifications_received.values.count : 0;
  return writeSummary('websocket', data, [
    `connected users: ${VUS} for ${DURATION}, 1 send per user every ${INTERVAL_MS}ms`,
    `sent / received: ${s} / ${r}  (in-flight at the end are not received)`,
    `e2e latency:     ${fmtTrend(m.ws_e2e_latency)}`,
    `ws connect:      ${fmtTrend(m.ws_connecting)}`,
  ]);
}
