# PingFlow

A standalone notification service. Other apps call it to notify their users by
email, SMS, push and in-app messages.

## The problem

Take a food delivery app (QuickBite). If it calls the email/SMS provider
directly inside its own request, things go wrong:

- A provider outage makes the whole request fail or hang.
- If the app crashes after saving an order but before sending, the
  notification is lost.
- Client retries create duplicate notifications.
- An OTP waits behind a 100,000-message marketing blast and arrives late.
- Users get messages on channels they turned off.
- With 2+ server instances, a real-time message processed on server B never
  reaches a user connected to server A.

## What PingFlow does

Apps call `POST /v1/notifications`. PingFlow must:

1. **Never lose a notification:** transactional outbox pattern.
2. **Never send duplicates:** idempotency keys and idempotent workers.
3. **Deliver urgent messages first:** priority queues.
4. **Survive provider failure:** retries with backoff and jitter, circuit
   breaker, failover to a backup provider, dead-letter queue (DLQ).
5. **Respect user preferences and quiet hours.**
6. **Deliver in-app messages in real time across instances:** WebSocket plus
   Redis Pub/Sub.
7. **Be observable and load-tested** with real, measured numbers.

## Stack

- Node.js, plain JavaScript, ES modules
- Fastify
- PostgreSQL with `pg` and raw SQL (no ORM)
- Redis with `ioredis`, BullMQ for queues
- `ws` for WebSockets
- zod for validation, pino for logs, prom-client for metrics
- Vitest and supertest for tests, k6 for load tests
- Docker Compose, MailHog for local email
- Providers (email, SMS, push) are **mocks** that can be told to fail

## Structure

```
src/
  api/          routes
  services/     business logic
  db/           pool, migrations, queries
  cache/        redis clients
  queue/        BullMQ queues
  workers/      outbox relay and channel workers
  middleware/   request-level concerns (validation, errors, rate limits)
  utils/        logger, config, helpers
src/realtime/   WebSocket server, Pub/Sub hub, realtime tokens
public/         dev-only test page (realtime-test.html)
scripts/        CLI scripts: create-tenant, repro, benchmarks, demos
monitoring/     Prometheus config, Grafana datasource + dashboard
deploy/         nginx config for the 2-instance cluster
Dockerfile      one image for API, workers and migrations
tests/
load-tests/
docker-compose.yml
PROBLEMS.md
README.md
```

## How we work

- I'm building this to learn and to explain it in interviews. Before the code
  for each step, write 3-5 lines on **what** gets built and **why**.
- Build only the part that was asked for. Nothing ahead.
- Keep code simple. Comment where the reasoning isn't obvious.
- Raw SQL everywhere, so queries can be shown and run with `EXPLAIN ANALYZE`.
- After each part: how to test it manually, plus 3 interview questions about
  what was just built.
- Never invent performance numbers. I measure them myself.
- Every real bug gets an entry in `PROBLEMS.md`: symptom, root cause, fix,
  before/after.
- Development is on Windows, so commands should work in PowerShell.

## Build plan and progress

| Part | What | Status |
|---|---|---|
| 1 | Foundation: folders, docker-compose (Postgres, Redis, MailHog), config, logger, Fastify `/health`, migration runner, `PROBLEMS.md` | Done |
| 2 | Database schema (tenants, users, templates, preferences, notifications, deliveries, inbox, outbox) and tenant API-key auth | Done |
| 3 | Templates API with Handlebars + HTML escaping, basic send flow (`POST /v1/notifications` → BullMQ `email` queue → email worker → MailHog), `GET /v1/notifications/:id` | Done |
| 4 | Reliability: repro script, idempotency keys (DB unique + Redis), transactional outbox + relay (`FOR UPDATE SKIP LOCKED`), retries with backoff + jitter, DLQ, idempotent worker, mock provider with chaos modes | Done |
| 5 | Routing: preferences + quiet hours API, router worker, priority lanes (critical/default/bulk) at every stage, scheduled notifications (BullMQ delayed jobs), SMS and push mock providers, priority benchmark | Done |
| 6 | Real-time in-app: inbox + cursor pagination, WebSocket with token auth, heartbeat, backpressure, reconnect replay, Redis Pub/Sub across instances, multi-instance demo, OFFSET vs cursor EXPLAIN ANALYZE | Done |
| 7 | Hardening: circuit breaker + fallback email provider, per-tenant token bucket (Redis Lua), digest window, Prometheus metrics (API + workers), graceful shutdown with drain, optional Prometheus + Grafana | Done |
| 8 | Measurement and docs: k6 throughput / WebSocket / failure tests (local and 2 instances behind nginx), results summary, Dockerfile + cluster compose profile, README with Mermaid diagrams and trade-offs, PROBLEMS.md cleanup | Done (my measured numbers still to fill in) |
