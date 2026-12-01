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

# 6. In a second terminal, start the outbox relay
npm run dev:relay

# 7. In a third terminal, start the email worker
npm run dev:worker
```

Check it's up: http://localhost:3000/health

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Start the API with auto-restart |
| `npm start` | Start the API |
| `npm run relay` / `npm run dev:relay` | Start the outbox relay (publishes outbox rows to BullMQ) |
| `npm run worker` / `npm run dev:worker` | Start the email worker (dev: auto-restart) |
| `npm run repro` | Reproduce duplicate / lost-notification scenarios and show the fixes |
| `npm run migrate` | Apply pending SQL migrations |
| `npm run create-tenant -- "Name"` | Create a tenant and print its API key (once) |
| `npm test` | Run tests (uses a separate `pingflow_test` database) |

## Authentication

Every `/v1/*` request needs the tenant's API key:

```
X-API-Key: pf_...
```

Missing, unknown or revoked keys get `401`. Only a SHA-256 hash of each key
is stored. `/health` is public.

## Local services

| Service | URL |
|---|---|
| API | http://localhost:3000 |
| MailHog UI | http://localhost:8025 |
| Postgres | localhost:5433 (user/pass/db: `pingflow`) |
| Redis | localhost:6379 |

## API

| Method | Path | Auth | What it does |
|---|---|---|---|
| GET | `/health` | none | Postgres + Redis status (200 or 503) |
| GET | `/v1/me` | API key | The tenant that owns the key |
| POST | `/v1/templates` | API key | Create a template (`{{var}}` is HTML-escaped; `{{{ }}}` is rejected) |
| GET | `/v1/templates` | API key | List your templates |
| POST | `/v1/notifications` | API key + `Idempotency-Key` | Queue a notification, returns `202` + id. A retry with the same key returns the original response (`Idempotent-Replayed: true`) |
| GET | `/v1/notifications/:id` | API key | Status and per-channel deliveries |

Errors always look like `{ "error": "code", "message": "...", "details": [...] }`.

### Example

```powershell
$h = @{ "X-API-Key" = "pf_..." }

Invoke-RestMethod -Method Post http://localhost:3000/v1/templates -Headers $h -ContentType "application/json" `
  -Body '{"name":"order_confirmed","subject":"Order {{orderId}}","body":"<p>Hi {{name}}, order {{orderId}} is on its way.</p>"}'

$h["Idempotency-Key"] = "order-QB-1"
Invoke-RestMethod -Method Post http://localhost:3000/v1/notifications -Headers $h -ContentType "application/json" `
  -Body '{"user":{"id":"cust_1","email":"asha@example.com"},"template":"order_confirmed","data":{"name":"Asha","orderId":"QB-1"}}'
```

### Admin: mock provider chaos switch (dev only)

Enabled when `ADMIN_TOKEN` is set; never in production.

```powershell
$adm = @{ "X-Admin-Token" = "dev-admin-token-change-me" }
Invoke-RestMethod -Method Put http://localhost:3000/admin/mock-provider/email -Headers $adm -ContentType "application/json" -Body '{"mode":"flaky","failRate":0.5}'
Invoke-RestMethod -Method Delete http://localhost:3000/admin/mock-provider/email -Headers $adm   # back to normal
```

Modes: `normal`, `fail` (100%), `flaky` (`failRate`), `slow` (`delayMs`, hits the send timeout).

## Architecture (so far)

```
client ──POST + Idempotency-Key──▶ API
                                    │  Redis: replay / in-progress check
                                    │
                    ONE transaction ▼
           Postgres: notification + delivery + outbox row
                                    │
                    outbox relay (FOR UPDATE SKIP LOCKED, at-least-once)
                                    ▼
                     Redis: BullMQ "email" queue (jobId = deliveryId)
                                    │
                    email worker (idempotent, timeout per send)
                       │                 │
               success │                 │ failure
                       ▼                 ▼
          mock provider → MailHog    retry with exponential backoff + jitter
          delivery: sent             ... after 5 attempts: delivery failed
                                         + job in "email-dlq"
```

## Load test results

_Measured in Part 9._
