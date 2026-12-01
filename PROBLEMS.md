# Problems log

Real bugs hit while building PingFlow, and how they were fixed.

Template:

```
## <short title>
- **Symptom:** what I saw
- **Root cause:** why it happened
- **Fix:** what changed
- **Before / after:** measured difference (if any)
```

---

## Migrations connected to the wrong Postgres
- **Symptom:** `npm run migrate` failed with `role "pingflow" does not exist`,
  even though `docker compose exec postgres psql -U pingflow` worked fine.
- **Root cause:** A PostgreSQL 17 installed directly on Windows (service
  `postgresql-x64-17`) was already listening on `0.0.0.0:5432`. Docker also
  published the container on 5432, but connections to `localhost:5432` reached
  the Windows Postgres first, which has no `pingflow` user. Found with
  `Get-NetTCPConnection -LocalPort 5432 -State Listen`, which showed two owners
  of the port: `postgres` and `com.docker.backend`.
- **Fix:** Published the container on host port 5433 (`"5433:5432"` in
  docker-compose.yml) and changed `DATABASE_URL` to use 5433. The local
  Postgres was left running untouched.
- **Before / after:** Before, every migration attempt failed at connect time.
  After, migrations connect and apply.
- **Lesson:** When an auth error says a user doesn't exist but you just created
  it, first check you're talking to the server you think you are.

## First email of a process sometimes timed out
- **Symptom:** In tests, the *first* email sent by a test file occasionally
  failed with `mock-email timed out after 1500ms`; every later send in the same
  file took ~55 ms. Seen in Part 4 (I raised the timeout from 300 ms to
  1500 ms, which only hid it) and again in Part 7.
- **Root cause:** `SMTP_HOST=localhost`. Nodemailer resolves the host itself
  with real DNS queries (`dns.resolve4` / `resolve6`) before falling back to the
  OS lookup, and caches the result for 5 minutes. So the first send of each
  process waited on the network's DNS server to answer about "localhost".
  Usually ~80 ms, but whenever that DNS server was slow, it took seconds.
  Found by timing a cold vs warm send for both hosts, then reading Nodemailer's
  `shared/index.js`.
- **Fix:** `SMTP_HOST=127.0.0.1` (default and `.env.example`). An IP address
  needs no lookup.
- **Before / after:** cold send, 3 runs each on my machine:
  `localhost` 148 / 137 / 141 ms vs `127.0.0.1` 65 / 62 / 64 ms; warm sends
  ~55 ms for both. The full suite then passed twice in a row with no timeouts.
- **Lesson:** "Only the first one is slow" usually means a cache is cold: DNS,
  connections, JIT. Find the cache instead of raising the timeout.
