# PingFlow

A notification service that other apps call to reach their users by **email,
SMS, push and in-app messages**, without losing, duplicating or delaying them.

Built with Node.js, Fastify, PostgreSQL (raw SQL), Redis, BullMQ and WebSockets.
Providers are mocks that can be told to fail, so every failure path can be
tested on a laptop.

**Live demo:** https://pingflow-j4ha.onrender.com/health ·
[real-time test page](https://pingflow-j4ha.onrender.com/realtime-test)
(free-tier deployment on Render + Supabase, running in single-process mode;
see [DEPLOY-FREE.md](DEPLOY-FREE.md)). The API needs a tenant key to send.

---

## The problem

Imagine a food delivery app, QuickBite. If it calls the email or SMS provider
directly inside its own request handlers, things go wrong:

| What happens | Why it hurts |
|---|---|
| The provider is down or slow | The app's own request fails or hangs |
| The app crashes after saving an order, before sending | The notification is silently lost |
| The client retries a request that timed out | The user gets the same message twice |
| An OTP is queued behind a 100,000-message marketing blast | The login code arrives minutes late and is useless |
| A user turned SMS marketing off | They get it anyway |
| The app runs 2+ server instances | A real-time message processed on server B never reaches a user connected to server A |

## What PingFlow does

Apps call one endpoint, `POST /v1/notifications`, and PingFlow takes
responsibility from there:

1. **Never loses a notification:** transactional outbox; the request is durable once we answer `202`.
2. **Never sends duplicates:** required `Idempotency-Key` (Postgres unique constraint + Redis fast path), idempotent workers.
3. **Urgent first:** priority lanes (`critical` / `default` / `bulk`) at every stage.
4. **Survives provider failure:** retries with exponential backoff + jitter, timeouts, circuit breaker, failover to a backup provider, dead-letter queue.
5. **Respects the user:** per channel + category opt-outs, quiet hours in the user's timezone, digests that combine repeated notifications.
6. **Real time across instances:** in-app inbox, WebSockets, Redis Pub/Sub, reconnect replay, cursor pagination.
7. **Protects itself and is observable:** per-tenant token-bucket rate limiting, Prometheus metrics, Grafana dashboard, graceful shutdown, k6 load tests.

## Architecture

```mermaid
flowchart LR
    client["Tenant app<br/>(e.g. QuickBite backend)"]
    browser["User's browser<br/>(WebSocket)"]

    subgraph api["API instances (Fastify, 1..N)"]
        http["REST API<br/>auth, rate limit, idempotency"]
        wsserver["WebSocket server<br/>heartbeat, replay"]
    end

    subgraph pg["PostgreSQL"]
        tables[("notifications, deliveries,<br/>users, preferences, templates")]
        outbox[("outbox")]
        inbox[("inbox")]
    end

    subgraph redis["Redis"]
        idem[("idempotency + rate limit<br/>+ digest keys")]
        routeq[["route-critical / -default / -bulk"]]
        chq[["email / sms / push / in_app<br/>x critical / default / bulk"]]
        dlq[["dead-letter"]]
        pubsub(("Pub/Sub<br/>user:{id}"))
    end

    relay["Outbox relay<br/>FOR UPDATE SKIP LOCKED"]
    router["Router<br/>preferences, quiet hours, digests"]
    workers["Delivery workers<br/>timeout, retries, circuit breaker"]
    providers["Providers<br/>email (primary + backup),<br/>SMS, push (mocks)"]

    client -->|"POST /v1/notifications<br/>Idempotency-Key"| http
    http <--> idem
    http -->|"one transaction"| tables
    http -->|"same transaction"| outbox
    relay -->|"poll by priority"| outbox
    relay --> routeq
    routeq --> router
    router --> tables
    router --> chq
    chq --> workers
    workers --> providers
    workers -->|"in_app"| inbox
    workers -->|"PUBLISH"| pubsub
    workers -->|"after last attempt"| dlq
    pubsub -->|"SUBSCRIBE (users on this instance)"| wsserver
    wsserver <--> browser
    wsserver -->|"replay since lastSeenId"| inbox
```

## The life of one notification

```mermaid
sequenceDiagram
    autonumber
    participant App as Tenant app
    participant API as API instance
    participant R as Redis
    participant PG as Postgres
    participant Relay as Outbox relay
    participant Router
    participant W as Delivery worker
    participant P as Provider
    participant B as Browser (WebSocket)

    App->>API: POST /v1/notifications (X-API-Key, Idempotency-Key)
    API->>R: token bucket (Lua): allowed?
    API->>R: idempotency key seen? (SET NX)
    API->>PG: one transaction: upsert user, insert notification, insert outbox row
    API-->>App: 202 Accepted {id, status: pending}
    Note over API,PG: From here on, a crash loses nothing:<br/>the outbox row is durable.

    Relay->>PG: SELECT ... FOR UPDATE SKIP LOCKED (ORDER BY priority, id)
    Relay->>R: add route job (lane by priority, jobId = notification id)
    Relay->>PG: mark outbox row published

    R->>Router: route job (delayed if scheduledAt / digest window)
    Router->>PG: preferences, quiet hours, digest members
    Router->>PG: insert one delivery per channel (ON CONFLICT DO NOTHING)
    Router->>R: add delivery jobs (channel + lane, delay if quiet hours)

    R->>W: delivery job
    W->>PG: load delivery (skip if already sent)
    W->>P: send via circuit breaker (backup if primary open), with timeout
    alt sent
        W->>PG: delivery = sent (guarded UPDATE), notification = completed
    else failed, attempts left
        W->>PG: record attempt + error
        W->>R: retry after exponential backoff + jitter
    else failed, last attempt
        W->>PG: delivery = failed
        W->>R: job to dead-letter queue
    end

    opt channel = in_app
        W->>PG: insert inbox row
        W->>R: PUBLISH user:{id}
        R-->>API: message (to every instance subscribed to that user)
        API-->>B: {type: notification, item}
    end
```

## Design decisions and trade-offs

| Decision | Why | Trade-off / what it costs |
|---|---|---|
| **Transactional outbox** instead of writing to Redis in the request | Postgres and Redis can't share a transaction; a crash between the two writes lost notifications (see PROBLEMS.md) | Extra table + relay process; up to ~200 ms of polling latency (LISTEN/NOTIFY could remove it) |
| **At-least-once + idempotent consumers** instead of "exactly once" | Exactly-once over a network isn't achievable; dedupe instead: `jobId` = id, guarded `UPDATE`s, `ON CONFLICT DO NOTHING` | One window remains: provider accepted, we crashed before recording `sent`. A stable `Message-ID` lets the receiver dedupe |
| **Idempotency: Postgres UNIQUE is the guarantee, Redis is the fast path** | Redis can lose keys (TTL, eviction, restart); the DB can't be bypassed | Two layers to reason about; a reused key with a different body is a 422 |
| **Routing at send time** (router after the queue, not in the API) | Preferences changed before a scheduled send are respected; the API stays fast | One more hop and queue |
| **Priority lanes at every stage** (relay order, route queues, channel queues, separate workers) | A lane only at the end isn't enough: an OTP can wait behind bulk in the relay or router too | More queues and workers; reserved capacity for `critical` sits idle most of the time |
| **Exponential backoff with equal jitter** | Spreads retries after an outage (no thundering herd) while always waiting at least half the delay | Slightly later retries than full jitter on average |
| **Circuit breaker per provider, failover only while OPEN** | Failing over right after a single failure can double-send (a timeout is ambiguous) | Up to N failures (default 5) before traffic moves; breaker state is per process, not shared |
| **Token bucket in a Redis Lua script, fail-open** | Atomic across all API instances; allows bursts, caps sustained rate; a limiter outage shouldn't become an API outage | During a Redis outage there's no rate limit |
| **Redis Pub/Sub per user + inbox table as source of truth** | Any instance can deliver to any user; per-user channels mean instances only get messages for their own users | Pub/Sub is fire-and-forget; correctness relies on replay from the inbox on reconnect |
| **Keyset (cursor) pagination** | Constant cost at any depth (see PROBLEMS.md for EXPLAIN ANALYZE) | No "jump to page 500"; needs a unique ordered key (`seq`) |
| **Digest leader chosen by `SET NX GET`** | One atomic command; two concurrent requests can't both lead | Members arriving after the grace period could miss the count (documented) |
| **Raw SQL, no ORM** | Every query can be read, indexed and EXPLAINed | More code to write by hand |

## Getting started

**Requirements:** Node.js 20.12+, Docker Desktop.

```powershell
docker compose up -d          # Postgres (:5433), Redis, MailHog
npm install
Copy-Item .env.example .env
npm run migrate
```

Then, in two terminals:

```powershell
npm run dev            # API on http://localhost:3000
```
```powershell
npm run dev:workers    # outbox relay + router + delivery workers (metrics on :9101)
```

Create a tenant (prints its API key once):

```powershell
npm run create-tenant -- "QuickBite"
```

Optional extras:

```powershell
docker compose --profile monitoring up -d          # Prometheus :9090, Grafana :3001 (admin/admin)
docker compose --profile cluster up -d --build     # 2 API instances behind nginx on :8080 + workers
```

The cluster uses its own database (`pingflow_cluster`) and queue prefix, so it
never mixes with `npm run dev`.

## Deployment

Production runs on one server with Docker Compose behind Caddy (automatic
HTTPS, WebSockets, `/metrics` blocked from the internet); only ports 80 and 443
are exposed. Step-by-step guide, operations, backups and troubleshooting:
[DEPLOY.md](DEPLOY.md).

```bash
cp .env.production.example .env    # set DOMAIN and three secrets
docker compose -f docker-compose.prod.yml up -d --build
```

**Free option:** Render (app + Redis) + Supabase (Postgres) + cron-job.org
(keep-alive), using `render.yaml`. Everything runs in one process with lanes off
to fit free-plan limits. Guide: [DEPLOY-FREE.md](DEPLOY-FREE.md).

## How to test

| What | Command |
|---|---|
| Unit + integration tests (separate `pingflow_test` DB) | `npm test` |
| Duplicates / lost notification / relay crash | `npm run repro` |
| OTP latency behind 5,000 bulk SMS, without vs with lanes | `npm run bench:priority` |
| Two instances, without vs with Redis Pub/Sub | `npm run demo:multi-instance` |
| OFFSET vs cursor pagination on 500,000 rows (EXPLAIN ANALYZE) | `npm run bench:pagination` |
| Real-time in a browser | open http://localhost:3000/realtime-test |
| Make a provider fail | `PUT /admin/mock-provider/:provider` (see below) |

### Load tests (k6)

Runs from the official k6 Docker image, no install needed. For fair numbers,
start the API with less logging (`$env:LOG_LEVEL="warn"; $env:LOG_FORMAT="json"; npm start`).

```powershell
.\load-tests\run.ps1 -Test throughput -Env @{ RATE = "200"; DURATION = "60s" }
.\load-tests\run.ps1 -Test websocket  -Env @{ VUS = "50"; DURATION = "60s" }
.\load-tests\run.ps1 -Test failure    -Env @{ RATE = "50"; DURATION = "60s"; FAIL_AT = "20s" }
.\load-tests\run.ps1 -Test all -Target cluster        # same tests through nginx + 2 instances
npm run results                                       # markdown tables of the latest results
```

| Script | Measures |
|---|---|
| `load-tests/throughput.js` | `POST /v1/notifications` at a fixed arrival rate: achieved rate, errors, p50 / p95 / p99 |
| `load-tests/websocket.js` | End-to-end latency: HTTP send -> outbox -> router -> worker -> Pub/Sub -> WebSocket |
| `load-tests/failure.js` | Primary email provider switched to 100% failure mid-run: API latency before/after, deliveries via primary vs backup, final failures |

## Measured results

Measured on 1 December 2026 with `.\load-tests\run.ps1 -Test all` (default
settings) and `npm run results`. Single runs on one laptop: k6, the API,
workers, Postgres, Redis and MailHog all share the same machine, so these show
behaviour, not production capacity.

**Machine:** Intel Core i5-13420H (12 logical cores), 16 GB RAM, Windows 11,
Docker Desktop (Docker 29.10.1), Node.js 24. Logging at `warn` / `json`.

### Throughput: `POST /v1/notifications`

30 s at a fixed arrival rate of 100 requests/s (open model).

| Target | Rate requested | Achieved | Errors | p50 | p95 | p99 |
|---|---|---|---|---|---|---|
| 1 instance | 100/s | 100.0/s (3,001 requests) | 0.00% | 13.7 ms | 31.3 ms | 40.4 ms |
| 2 instances + nginx | 100/s | 100.0/s (3,001 requests) | 0.00% | 9.3 ms | 26.8 ms | 44.4 ms |

100/s did not saturate either setup (0 dropped iterations), so this is a
latency measurement at 100/s, not a maximum throughput.

### WebSocket end-to-end latency

20 connected users for 30 s, each sending itself one in-app notification per
second. Latency = HTTP send -> outbox -> relay -> router -> worker -> inbox ->
Redis Pub/Sub -> WebSocket, measured in the same k6 process (no clock skew).

| Target | Users | Sent / received | p50 | p95 | p99 |
|---|---|---|---|---|---|
| 1 instance | 20 | 787 / 773 | 226.0 ms | 309.0 ms | 344.3 ms |
| 2 instances + nginx | 20 | 793 / 775 | 183.0 ms | 283.3 ms | 320.0 ms |

The difference between sent and received is notifications still in flight
when each socket closed at the end of its session; they are in the inbox and
would replay on reconnect. Most of the latency is the outbox relay's polling
interval (200 ms when idle); LISTEN/NOTIFY would remove most of it.

### Provider failure mid-run

20 email notifications/s for 60 s; the primary email provider switched to 100%
failure at 20 s.

| Target | API p95 before | API p95 after | Via primary | Via backup | Retries | Failed for good |
|---|---|---|---|---|---|---|
| 1 instance | 31.3 ms | 32.0 ms | 398 | 764 | 7 | 0 |
| 2 instances + nginx | 21.1 ms | 23.9 ms | 400 | 765 | 6 | 0 |

The circuit breaker opened in both runs. API latency was essentially
unchanged because the API never calls providers, and no notification failed
for good. (A few deliveries were still queued when the test ended.)

### Other measurements

Single runs, from the scripts named (details in [PROBLEMS.md](PROBLEMS.md)).

| Experiment | Without | With |
|---|---|---|
| OTP latency behind 5,000 bulk SMS (`bench:priority`, shared queue vs priority lanes) | 36,857 ms | 183 ms |
| In-app push to a user on another instance (`demo:multi-instance`, without vs with Redis Pub/Sub) | not delivered within 4,000 ms | 103 ms |
| Inbox page at depth 449,980 of 450,000 (`bench:pagination`, OFFSET vs cursor) | 58.4 ms, 13,560 buffers | 0.064 ms, 4 buffers |

## API

| Method | Path | Auth | What it does |
|---|---|---|---|
| GET | `/health` | none | Postgres + Redis status (200, or 503 when degraded or shutting down) |
| GET | `/metrics` | none | Prometheus metrics (keep internal in production) |
| GET | `/v1/me` | API key | The tenant that owns the key |
| POST | `/v1/templates` | API key | Create a template per channel (`{{var}}`, HTML-escaped in email; `{{{ }}}` rejected) |
| GET | `/v1/templates` | API key | List templates |
| PUT / GET | `/v1/users/:id/preferences` | API key | Timezone, quiet hours, per channel + category opt-outs |
| POST | `/v1/notifications` | API key + `Idempotency-Key` | Accept a notification: `202` + id |
| GET | `/v1/notifications/:id` | API key | Status and per-channel deliveries |
| GET | `/v1/users/:id/inbox?limit=&cursor=&unread=` | API key | In-app inbox, cursor pagination, unread count |
| PATCH | `/v1/users/:id/inbox/:itemId` | API key | `{ "read": true \| false }` |
| POST | `/v1/users/:id/realtime-token` | API key | Short-lived token for the user's browser |
| WS | `/v1/realtime?token=&lastSeenId=` | realtime token | Live in-app notifications; replays missed ones |
| PUT / GET / DELETE | `/admin/mock-provider/:provider` | `X-Admin-Token` (dev only) | Chaos switch: `normal`, `fail`, `flaky`, `slow` for `email`, `email_backup`, `sms`, `push`, `in_app` |

Every `/v1` response carries `RateLimit-Limit` / `RateLimit-Remaining`;
over the limit you get `429` + `Retry-After`. Errors always look like
`{ "error": "code", "message": "...", "details": [...] }`.

### `POST /v1/notifications` body

| Field | Default | Notes |
|---|---|---|
| `user.id` | required | Your own user id |
| `user.email` / `phone` / `pushToken` | | Needed for the channels you use; saved for next time. Phone in E.164 (`+91...`) |
| `channels` | `["email"]` | Any of `email`, `sms`, `push`, `in_app` |
| `template`, `data` | required, `{}` | One template per channel with the same name |
| `category` | `transactional` | Matched against preferences; used for digests |
| `priority` | `normal` | `critical` (own lane, ignores quiet hours, never digested), `high`, `normal`, `bulk` |
| `scheduledAt` | now | ISO time, up to 30 days ahead |
| `digestWindowSec` | none | Combine this user's same-category notifications in the window into one (`{{digestCount}}`, `{{digestItems}}`) |

### Example

```powershell
$h = @{ "X-API-Key" = "pf_..." }
Invoke-RestMethod -Method Post http://localhost:3000/v1/templates -Headers $h -ContentType "application/json" `
  -Body '{"name":"otp","channel":"sms","body":"Your code is {{code}}"}'

$h["Idempotency-Key"] = "otp-cust_1-1"
Invoke-RestMethod -Method Post http://localhost:3000/v1/notifications -Headers $h -ContentType "application/json" `
  -Body '{"user":{"id":"cust_1","phone":"+919876543210"},"channels":["sms"],"template":"otp","data":{"code":"482913"},"category":"otp","priority":"critical"}'
```

## Local services

| Service | URL |
|---|---|
| API | http://localhost:3000 (cluster: http://localhost:8080) |
| MailHog (email inbox) | http://localhost:8025 |
| Postgres | localhost:5433 (user / pass / db: `pingflow`) |
| Redis | localhost:6379 |
| Worker metrics | http://localhost:9101/metrics (cluster: :9201) |
| Prometheus / Grafana | http://localhost:9090 / http://localhost:3001 |

Sent SMS and push (mocks) are kept in Redis:
`docker compose exec redis redis-cli LRANGE pingflow:mock:sent:sms 0 9`

## Project structure

```
src/
  api/          routes (thin: validate, call a service)
  services/     business logic, providers, idempotency, digests
  db/           pool, migrations (plain .sql), queries
  cache/        Redis client, token bucket (Lua)
  queue/        BullMQ queues and priority lanes
  workers/      outbox relay, router, delivery processor, process entry points
  middleware/   API key auth, rate limiting
  realtime/     WebSocket server, Pub/Sub hub, realtime tokens
  utils/        config (zod), logger, metrics, backoff, circuit breaker, quiet hours
tests/          Vitest + supertest (101 tests)
load-tests/     k6 scripts and runner
scripts/        CLI tools, demos, benchmarks
monitoring/     Prometheus + Grafana provisioning
deploy/         nginx config for the 2-instance cluster
```

## Known limitations

- Breaker state is per worker process (each process trips on its own).
- The relay polls (~200 ms); LISTEN/NOTIFY would make it instant.
- Reconnect replay uses `seq > lastSeenId`; two in-app items for the same user committing out of order in the same instant could be skipped on replay (see `src/db/inbox.js`).
- Providers are mocks; real ones would also need webhook handling for delivery receipts and bounces.

See [PROBLEMS.md](PROBLEMS.md) for the real bugs found while building this, with
measurements before and after each fix.
