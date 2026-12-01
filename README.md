# PingFlow

A notification service that other apps call to reach their users by email,
SMS, push and in-app messages, without losing, duplicating or delaying them.

> Work in progress. See [PROJECT.md](PROJECT.md) for the full design and build plan.

## Requirements

- Node.js 20.12+
- Docker Desktop

## Getting started

```powershell
# 1. Start Postgres, Redis and MailHog
docker compose up -d

# 2. Install dependencies
npm install

# 3. Create your env file
Copy-Item .env.example .env

# 4. Apply database migrations
npm run migrate

# 5. Start the API (restarts on file changes)
npm run dev

# 6. In a second terminal: relay + router + delivery workers
npm run dev:workers
```

Check it's up: http://localhost:3000/health

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` / `npm start` | Start the API (dev: auto-restart) |
| `npm run dev:workers` / `npm run workers` | Relay, router and delivery workers in one process (local dev) |
| `npm run relay` | Outbox relay only (publishes outbox rows to BullMQ) |
| `npm run router` | Router only (preferences, quiet hours, one job per channel) |
| `npm run worker` | Delivery workers only (email, SMS, push) |
| `npm run repro` | Duplicate / lost-notification / relay-crash scenarios |
| `npm run bench:priority` | OTP latency behind 5,000 bulk SMS, without vs with priority lanes |
| `npm run demo:multi-instance` | Two API instances: in-app push lost without Redis Pub/Sub, delivered with it |
| `npm run bench:pagination` | Seeds 500,000 inbox rows, compares OFFSET vs cursor with EXPLAIN ANALYZE (`-- --cleanup` removes them) |
| `npm run migrate` | Apply pending SQL migrations |
| `npm run create-tenant -- "Name"` | Create a tenant and print its API key (once) |
| `npm test` | Run tests (uses a separate `pingflow_test` database) |

## Authentication

Every `/v1/*` request needs the tenant's API key:

```
X-API-Key: pf_...
```

Missing, unknown or revoked keys get `401`. Only a SHA-256 hash of each key
is stored. `/health` and `/metrics` are public.

**Rate limits:** each tenant has a token bucket (default 20 requests/s, bursts
up to 40; override per tenant in `tenants.rate_limit_per_sec` /
`rate_limit_burst`). Over the limit: `429` with `Retry-After`. Every response
carries `RateLimit-Limit` and `RateLimit-Remaining`.

## Local services

| Service | URL |
|---|---|
| API | http://localhost:3000 |
| MailHog UI (email) | http://localhost:8025 |
| Postgres | localhost:5433 (user/pass/db: `pingflow`) |
| Redis | localhost:6379 |
| API metrics | http://localhost:3000/metrics |
| Worker metrics | http://localhost:9101/metrics |
| Prometheus (optional) | http://localhost:9090 |
| Grafana (optional) | http://localhost:3001 (dashboard "PingFlow"; admin / admin) |

Monitoring is optional: `docker compose --profile monitoring up -d` starts
Prometheus and Grafana with the PingFlow dashboard already loaded.

Sent SMS and push messages (mocks) are kept in Redis:
`docker compose exec redis redis-cli LRANGE pingflow:mock:sent:sms 0 9`

## API

| Method | Path | Auth | What it does |
|---|---|---|---|
| GET | `/health` | none | Postgres + Redis status (200 or 503) |
| GET | `/v1/me` | API key | The tenant that owns the key |
| POST | `/v1/templates` | API key | Create a template per channel (`{{var}}` is HTML-escaped in email; `{{{ }}}` is rejected) |
| GET | `/v1/templates` | API key | List your templates |
| PUT | `/v1/users/:id/preferences` | API key | Replace a user's timezone, quiet hours and per channel + category opt-outs |
| GET | `/v1/users/:id/preferences` | API key | Read them |
| POST | `/v1/notifications` | API key + `Idempotency-Key` | Queue a notification, returns `202` + id. A retry with the same key returns the original response (`Idempotent-Replayed: true`) |
| GET | `/v1/notifications/:id` | API key | Status and per-channel deliveries (`sent`, `skipped` + reason, `notBefore` when held by quiet hours) |
| GET | `/v1/users/:id/inbox?limit=&cursor=&unread=` | API key | In-app inbox, newest first, cursor pagination (`nextCursor`), `unreadCount` |
| PATCH | `/v1/users/:id/inbox/:itemId` | API key | `{ "read": true \| false }` |
| POST | `/v1/users/:id/realtime-token` | API key | Short-lived token for the user's browser to open the WebSocket |
| WS | `/v1/realtime?token=&lastSeenId=` | realtime token | Live in-app notifications; replays items newer than `lastSeenId` on (re)connect |

### Real-time in-app notifications

Try it in a browser: start the API and workers, then open
http://localhost:3000/realtime-test, paste an API key, connect, and send an
`in_app` notification (an `in_app` template must exist).

- **Auth:** the tenant's backend requests a token (API key) and gives it to its
  logged-in user. The API key never reaches the browser.
- **Multiple instances:** delivery publishes on Redis channel `user:<id>`; every
  API instance subscribes for the users connected to it.
- **Reliability:** the inbox table is the source of truth. A reconnecting
  client sends `lastSeenId` and gets what it missed.
- **Heartbeat:** ping every 30 s; no pong by the next ping means the socket is dead and is terminated.
- **Backpressure:** a client with over 1 MB unsent is disconnected (it replays on reconnect).
- In-app text is plain text: render it with `textContent`, not as HTML.

`POST /v1/notifications` body:

| Field | Default | Notes |
|---|---|---|
| `user.id` | required | Your own user id |
| `user.email` / `user.phone` / `user.pushToken` | | Needed for the channels you use; saved for next time. Phone in E.164 (`+91...`) |
| `channels` | `["email"]` | Any of `email`, `sms`, `push` |
| `template`, `data` | required / `{}` | One template per channel with the same name |
| `category` | `transactional` | Matched against the user's preferences |
| `priority` | `normal` | `critical` (OTP, security: own lane, ignores quiet hours), `high`, `normal`, `bulk` (marketing) |
| `scheduledAt` | now | ISO time, up to 30 days ahead |
| `digestWindowSec` | none | Combine this user's notifications of the same category within the window into one (template can use `{{digestCount}}`, `{{digestItems}}`). Not for `critical`. Later ones answer `{ "status": "digested", "digestedInto": "<id>" }` |

Errors always look like `{ "error": "code", "message": "...", "details": [...] }`.

### Example

```powershell
$h = @{ "X-API-Key" = "pf_..." }

Invoke-RestMethod -Method Post http://localhost:3000/v1/templates -Headers $h -ContentType "application/json" `
  -Body '{"name":"otp","channel":"sms","body":"Your code is {{code}}"}'

Invoke-RestMethod -Method Put http://localhost:3000/v1/users/cust_1/preferences -Headers $h -ContentType "application/json" `
  -Body '{"timezone":"Asia/Kolkata","quietHours":{"start":"22:00","end":"08:00"},"channels":[{"channel":"sms","category":"marketing","enabled":false}]}'

$h["Idempotency-Key"] = "otp-cust_1-1"
Invoke-RestMethod -Method Post http://localhost:3000/v1/notifications -Headers $h -ContentType "application/json" `
  -Body '{"user":{"id":"cust_1","phone":"+919876543210"},"channels":["sms"],"template":"otp","data":{"code":"482913"},"category":"otp","priority":"critical"}'
```

### Admin: mock provider chaos switch (dev only)

Enabled when `ADMIN_TOKEN` is set; never in production. One switch per channel.

```powershell
$adm = @{ "X-Admin-Token" = "dev-admin-token-change-me" }
Invoke-RestMethod -Method Put http://localhost:3000/admin/mock-provider/sms -Headers $adm -ContentType "application/json" -Body '{"mode":"flaky","failRate":0.5}'
Invoke-RestMethod -Method Delete http://localhost:3000/admin/mock-provider/sms -Headers $adm   # back to normal
```

Providers: `email`, `email_backup`, `sms`, `push`, `in_app`.
Modes: `normal`, `fail` (100%), `flaky` (`failRate`), `slow` (`delayMs`, hits the provider timeout).

### Failure handling

- **Circuit breaker per provider:** after 5 consecutive failures the circuit
  opens; calls fail fast for 30 s, then one trial call decides whether to close it.
- **Fallback:** while the primary email provider's circuit is open, email goes
  through `email_backup`. A single failure does not fail over (a timeout may
  still have delivered); the job retries with backoff instead.
- **Graceful shutdown (SIGTERM / Ctrl+C):** `/health` turns 503 (optionally
  wait `SHUTDOWN_DRAIN_MS`), stop accepting requests, close WebSockets with
  1001, let in-flight jobs finish, then close queues, Postgres and Redis.

## Architecture (so far)

```
client ──POST + Idempotency-Key──▶ API ── Redis: replay / in-progress check
                                    │
                    ONE transaction ▼
             Postgres: notification + outbox row (with priority)
                                    │
           outbox relay: ORDER BY priority, id  (FOR UPDATE SKIP LOCKED)
                                    │  scheduledAt -> BullMQ delayed job
                                    ▼
             route-critical │ route-default │ route-bulk          (Redis)
                                    │
           router: preferences (skip opted-out channels),
                   quiet hours (hold non-critical), one delivery per channel
                                    ▼
  email-{lane} │ sms-{lane} │ push-{lane} │ in_app-{lane}  (workers per lane)
                                    │
     delivery worker: idempotent, timeout per send, circuit breaker per
     provider (email fails over to the backup while the primary is open),
     retries with exponential backoff + jitter, after 5 attempts -> "dead-letter" queue
                                    ▼
     email -> MailHog   SMS / push -> Redis list (mocks)
     in_app -> inbox table, then Redis PUBLISH user:<id>
                                    │
             every API instance SUBSCRIBEs for its connected users
                                    ▼
                  WebSocket -> the user's browser (any instance)
```

Priority applies at every hop. A critical OTP is published by the relay
before older bulk rows, routed by its own router workers, and sent by its own
SMS workers, so a marketing backlog can't hold it up.

## Load test results

_Measured in Part 9._
