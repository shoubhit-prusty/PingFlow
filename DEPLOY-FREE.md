# Free deployment (Render + Supabase + cron-job.org)

No credit card needed. Free plans change: check each site's current terms.

| Piece | Where | Free plan notes |
|---|---|---|
| API + WebSockets + workers (one process) | **Render** web service | Sleeps after ~15 min without requests; 750 instance hours/month |
| Redis | **Render** Key Value | Small (MBs), few connections, **not persisted**: a restart empties it |
| PostgreSQL | **Supabase** | Always on; paused only after long inactivity |
| Keep-alive | **cron-job.org** | Calls `/health` every 10 min so Render doesn't sleep |

What's different from the full deployment (`DEPLOY.md`):

- All background work runs inside the API process (`EMBED_ALL_WORKERS=true`).
- Priority lanes are off (`PRIORITY_LANES=false`): only the 5 default-lane
  workers run, about 15 Redis connections instead of about 45.
- Mock emails are stored in Redis (`EMAIL_TRANSPORT=store`) instead of MailHog.
- Free Redis isn't persisted: jobs waiting in Redis when it restarts are lost
  (their notifications stay `pending`/`processing`). Fine for a demo; the full
  Compose deployment uses persistent Redis.

---

## 1. Supabase: the database (10 min)

1. Go to **supabase.com** → **Start your project** → sign in with GitHub.
2. **New project**:
   - Name: `pingflow`
   - Database password: click **Generate a password**, then make sure it has
     only letters and numbers (special characters must be URL-encoded in the
     connection string). **Save it somewhere.**
   - Region: **Southeast Asia (Singapore)** (same region as Render below)
3. Wait about 2 minutes for it to finish setting up.
4. **Turn off the automatic Data API** (important for security). Supabase
   publishes tables in the `public` schema through a web API; PingFlow doesn't
   use it, and without this step its tables could be read with Supabase's
   public key. **Project Settings → Data API**: turn **off** "Enable Data API"
   (or remove `public` from the exposed schemas).
5. Get the connection string: click **Connect** (top of the project page) →
   **Session pooler** → copy the URI. It looks like:
   ```
   postgresql://postgres.abcdefghij:[YOUR-PASSWORD]@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres
   ```
   Replace `[YOUR-PASSWORD]` with your password, and add this to the end:
   ```
   ?sslmode=no-verify
   ```
   Use the **Session pooler** (port 5432), not the Transaction pooler (6543):
   our migrations use a session-level lock, and Render can't reach Supabase's
   IPv6-only direct address.

   `sslmode=no-verify` encrypts the connection but skips checking Supabase's
   certificate chain (which isn't signed by a public authority). Acceptable for
   a demo; for production, download Supabase's CA certificate and verify it.

## 2. Render: the app and Redis (10 min)

1. Go to **render.com** → sign in with **GitHub** and allow access to the
   `PingFlow` repository.
2. **New** → **Blueprint** → pick the `PingFlow` repository. Render reads
   `render.yaml` and shows two resources: web service `pingflow` and key value
   `pingflow-redis`.
3. It asks for **DATABASE_URL**: paste the Supabase URI from step 1.5 (with
   `?sslmode=no-verify` at the end).
4. Click **Apply** / **Deploy Blueprint**. The first build takes a few
   minutes. Watch the logs of `pingflow`: you should see the migrations, then
   `Server listening`.
5. Your URL is shown at the top of the `pingflow` service, e.g.
   `https://pingflow-abcd.onrender.com`.

If the Blueprint option complains about something, create them by hand: a
**Key Value** instance (free, region Singapore, eviction policy `noeviction`),
then a **Web Service** from the repo with the build/start commands and the
environment variables from `render.yaml` (`REDIS_URL` = the key value's
internal URL, `REALTIME_TOKEN_SECRET` = a random 64-character hex string).

## 3. Check it works

Open in your browser:

- `https://pingflow-abcd.onrender.com/health` → `"status":"ok"`
- `https://pingflow-abcd.onrender.com/realtime-test` → the test page

Create a tenant. Render's free plan has no shell, so run the script **on your
laptop**, pointing at the Supabase database (in the PingFlow folder):

```powershell
$env:DATABASE_URL = "postgresql://postgres.abcdefghij:PASSWORD@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=no-verify"
npm run create-tenant -- "QuickBite"
Remove-Item Env:DATABASE_URL
```

Copy the `pf_...` key, then follow step 9 of `DEPLOY.md` with your Render URL
to create a template and send a notification. Open `/realtime-test`, paste
the key and connect to see it arrive live.

## 4. cron-job.org: keep it awake (5 min)

1. Go to **cron-job.org** → sign up (free).
2. **Create cronjob**:
   - Title: `PingFlow keep-alive`
   - URL: `https://pingflow-abcd.onrender.com/health`
   - Schedule: **every 10 minutes**
3. Save. Check its history after a while: each run should show status `200`.

Without this, the service sleeps after about 15 minutes idle, and the first
request after that takes 30–60 seconds while it wakes up (and background jobs
pause while it sleeps).

---

## Updating

`autoDeploy` is on: every `git push` to `main` redeploys automatically.
Render sends SIGTERM to the old instance, and PingFlow shuts down gracefully
(finishes requests and in-flight jobs) before the new one takes over.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Logs: `Invalid environment configuration: DATABASE_URL` | URL not pasted, or the password has special characters: URL-encode them or reset the password to letters + numbers |
| `password authentication failed` | Wrong password in the URL, or used `[YOUR-PASSWORD]` literally |
| `self-signed certificate in certificate chain` | `?sslmode=no-verify` missing at the end of `DATABASE_URL` |
| `ENETUNREACH` / IPv6 address in the error | Used the direct connection string; use the **Session pooler** one |
| `ERR max number of clients reached` | Lanes are on; check `PRIORITY_LANES=false` |
| BullMQ warning about eviction policy | Set the key value's eviction policy to `noeviction` |
| First request takes ~50 s | The service was asleep: check the cron-job.org job is running |
