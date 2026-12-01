# Problems log

Real problems hit while building PingFlow: what I saw, why it happened, what
fixed it, and what changed. Numbers are from single runs on my development
laptop (Windows 11, Docker Desktop) unless stated otherwise; they show the
size of the effect, not benchmarks.

Every entry uses the same format:

```
## N. Title
- **Part:** where it came up
- **Symptom:** what I observed
- **Root cause:** why it happened
- **Fix:** what changed (files)
- **Before / after:** what I measured
- **Lesson:** what I'd look for next time
```

| # | Problem | Area |
|---|---|---|
| 1 | Migrations connected to the wrong Postgres | Environment |
| 2 | Client retries created duplicate notifications | Idempotency |
| 3 | A crash between DB commit and queue publish lost notifications | Outbox |
| 4 | An OTP waited ~37 s behind a marketing blast | Priority |
| 5 | Real-time messages didn't reach users on another instance | Pub/Sub |
| 6 | Deep inbox pages got slower the deeper you went | Pagination |
| 7 | The first email of a process sometimes timed out | DNS |
| 8 | Empty JSON body rejected with 400 | HTTP client |
| 9 | Half the cluster's real-time events never arrived | Shared state |

---

## 1. Migrations connected to the wrong Postgres
- **Part:** 1 (foundation)
- **Symptom:** `npm run migrate` failed with `role "pingflow" does not exist`,
  even though `docker compose exec postgres psql -U pingflow` worked.
- **Root cause:** A PostgreSQL 17 installed directly on Windows (service
  `postgresql-x64-17`) already listened on `0.0.0.0:5432`. Connections to
  `localhost:5432` reached it instead of the container, and it has no
  `pingflow` user. `Get-NetTCPConnection -LocalPort 5432 -State Listen` showed
  two owners of the port: `postgres` and `com.docker.backend`.
- **Fix:** Publish the container on host port 5433 (`docker-compose.yml`) and
  use 5433 in `DATABASE_URL`. The local Postgres was left untouched.
- **Before / after:** Every migration failed at connect time / migrations apply.
- **Lesson:** When an auth error says a user doesn't exist but you just created
  it, check you're talking to the server you think you are.

## 2. Client retries created duplicate notifications
- **Part:** 4 (reliability), reproduced with `npm run repro`
- **Symptom:** Sending the same request twice (a client retrying after a
  timeout) created 2 notifications and 2 queued emails. Retrying with the same
  `Idempotency-Key` returned `409`, so the client couldn't learn whether the
  first request had worked or what its id was.
- **Root cause:** No idempotency: every request was treated as new, and the
  unique constraint only produced an error.
- **Fix:** `Idempotency-Key` is required. The Postgres `UNIQUE (tenant_id,
  idempotency_key)` is the guarantee; Redis (`SET NX`) answers retries fast and
  reports "in progress" for concurrent duplicates. On a unique violation the
  existing notification is returned. A request hash rejects a reused key with
  a different body (422). (`src/services/idempotency.js`,
  `src/services/notifications.js`)
- **Before / after:** Retry without key: 2 notifications / now `400` (key
  required). Retry with key: `409` / `202` with the original id
  (`Idempotent-Replayed: true`). 10 identical concurrent requests: exactly 1
  notification (test). Redis key deleted: still 1 (database fallback, test).
- **Lesson:** "Check, then insert" races; let a unique constraint decide, and
  return the winner's result instead of an error.

## 3. A crash between DB commit and queue publish lost notifications
- **Part:** 4 (reliability), reproduced with `npm run repro` and fault
  injection (`FAULT_CRASH_POINT=after_db_commit`)
- **Symptom:** After a simulated crash (exit 137) right after the commit, the
  notification existed in Postgres as `queued`, but no job existed in Redis.
  Nothing would ever send it, and nothing reported an error.
- **Root cause:** The dual-write problem: Postgres and Redis can't share a
  transaction, so a crash between the two writes leaves them disagreeing.
- **Fix:** Transactional outbox: the "publish this job" message is an `outbox`
  row written in the same transaction; a relay publishes rows with
  `FOR UPDATE SKIP LOCKED` and marks them published. Downstream dedupe
  (`jobId`, idempotent workers) absorbs the relay's at-least-once republish.
  (`src/workers/outboxRelay.js`, `src/db/outbox.js`)
- **Before / after:** After the API crash: job in queue NO / yes. Relay
  crashed after publishing but before marking: the row was published again on
  restart, and BullMQ still held exactly 1 job (jobId dedupe).
- **Lesson:** If two systems must both change, make one of them the source of
  truth and derive the other from it.

## 4. An OTP waited ~37 s behind a marketing blast
- **Part:** 5 (routing), measured with `npm run bench:priority`
  (5,000 bulk SMS then 1 critical OTP; mock SMS 20 ms; concurrency 5 per queue)
- **Symptom:** With one shared FIFO queue per stage, the OTP was delivered
  after 4,999 of the 5,000 marketing messages.
- **Root cause:** FIFO everywhere: the outbox relay (`ORDER BY id`), the route
  queue and the SMS queue all served the blast first, and the bulk backlog
  used all worker capacity.
- **Fix:** Priority lanes at every stage: outbox rows carry a priority and the
  relay publishes `ORDER BY priority, id`; route and channel queues are split
  into `critical` / `default` / `bulk` with separate workers per lane.
  (`src/queue/queues.js`, `src/db/outbox.js`, `src/workers/createWorkers.js`)
- **Before / after:** OTP latency (created -> delivered, Postgres clock):
  36,857 ms / 183 ms. Bulk sent before the OTP: 4,999 / 265 of 5,000.
  Bulk backlog when the OTP arrived: 4,765 in both runs.
- **Lesson:** Priority has to exist at every hop; one fast lane at the end
  doesn't help if the message is stuck earlier.

## 5. Real-time messages didn't reach users on another instance
- **Part:** 6 (real-time), reproduced with `npm run demo:multi-instance`
  (instance A holds the WebSocket; only instance B runs the in-app worker)
- **Symptom:** The message was processed on B and written to the inbox, but
  the user's WebSocket on A received nothing within 4 s.
- **Root cause:** A WebSocket lives in one process. B pushed only to its own
  sockets and had none for that user.
- **Fix:** Redis Pub/Sub with one channel per user: the worker publishes; every
  instance subscribes to the channels of the users connected to it. The inbox
  table stays the source of truth; reconnecting clients replay from it.
  (`src/realtime/hub.js`, `src/realtime/server.js`)
- **Before / after:** Live push to the user on A: nothing in 4,000 ms /
  received after 103 ms.
- **Lesson:** Anything held in memory (sockets, caches, breakers) is per
  instance; ask what happens with two.

## 6. Deep inbox pages got slower the deeper you went
- **Part:** 6, measured with `npm run bench:pagination`
  (500,000 inbox rows; one user with 450,000; page size 20; median of 3 warm runs)
- **Symptom:** `LIMIT 20 OFFSET n` got slower as `n` grew.
- **Root cause:** OFFSET still reads every skipped row through the index and
  throws it away (`actual rows=450000` in the plan).
- **Fix:** Keyset (cursor) pagination: `WHERE user_id = $1 AND seq < $cursor
  ORDER BY seq DESC LIMIT 20`, with index `(user_id, seq DESC)` and an
  increasing `seq` column (UUIDs and timestamps can't serve as cursors).
  (`src/db/inbox.js`, migration 008)
- **Before / after:** At 449,980 rows deep: 58.403 ms and 13,560 buffers /
  0.064 ms and 4 buffers. At 100,000: 14.229 ms / 0.061 ms. At 0: about equal.
- **Lesson:** Look at buffers in `EXPLAIN (ANALYZE, BUFFERS)`, not just time:
  it shows how much work grows with input.

## 7. The first email of a process sometimes timed out
- **Part:** 4 (first seen), 7 (root cause found)
- **Symptom:** The first email a test file sent occasionally failed with
  `timed out after 1500ms`; later sends took ~55 ms. In Part 4 I raised the
  test timeout from 300 ms to 1500 ms, which only hid it.
- **Root cause:** `SMTP_HOST=localhost`. Nodemailer resolves the host itself
  with real DNS queries (`dns.resolve4` / `resolve6`) before falling back to
  the OS lookup, and caches the answer for 5 minutes. The first send of every
  process waited on the network's DNS server; when it was slow, seconds.
- **Fix:** `SMTP_HOST=127.0.0.1` (default and `.env.example`). An IP needs no
  lookup.
- **Before / after:** Cold send, 3 runs each: `localhost` 148 / 137 / 141 ms vs
  `127.0.0.1` 65 / 62 / 64 ms (warm: ~55 ms both). Full suite passed twice in a
  row without timeouts afterwards.
- **Lesson:** "Only the first one is slow" means a cold cache (DNS,
  connections, JIT). Find the cache instead of raising the timeout.

## 8. Empty JSON body rejected with 400
- **Part:** 6 (multi-instance demo) and 8 (k6 WebSocket test), same bug twice
- **Symptom:** `POST /v1/users/:id/realtime-token` failed, so the token was
  `undefined` and the WebSocket URL invalid (demo); the k6 test connected
  0 users and received 0 messages.
- **Root cause:** The client sent `Content-Type: application/json` with no
  body. Fastify correctly rejects an empty body labelled as JSON.
- **Fix:** Only send the JSON content type when there is a body
  (`scripts/demo-multi-instance.js`, `load-tests/websocket.js`); both now log
  the status and body when the token request fails.
- **Before / after:** 0 connected / all connected (k6 smoke: 58 sent, 57 received).
- **Lesson:** Make test clients print the server's error body; the 400
  message explained it immediately.

## 9. Half the cluster's real-time events never arrived
- **Part:** 8 (2 API instances behind nginx, k6 WebSocket test)
- **Symptom:** Against the cluster: 79 notifications sent, 38 received.
  Against a single instance: 58 sent, 57 received.
- **Root cause:** The cluster had its own Redis prefix (`pingflow-cluster`) but
  shared the Postgres database, and so the `outbox` table, with
  `npm run dev:workers` running on the host. Two relays polled one outbox
  (`SKIP LOCKED` working as designed); rows taken by the host relay went into
  the host's queues and were published on `pingflow:user:<id>`, where the
  cluster's instances weren't listening. Of the last 40 probes, 15 had been
  routed by the host relay.
- **Fix:** The cluster gets its own database (`pingflow_cluster`, created by
  `scripts/ensure-database.js` in the migrate job).
- **Before / after:** 79 sent / 38 received, then 80 sent / 76 received (the
  rest were in flight when the sockets closed).
- **Lesson:** Isolation has to cover every shared resource: a key prefix
  isolates Redis, not the database. Two deployments, two databases.
