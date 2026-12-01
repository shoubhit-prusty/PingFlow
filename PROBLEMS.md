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
