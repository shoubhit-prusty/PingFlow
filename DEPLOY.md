# Deploying PingFlow

PingFlow runs on one Linux server with Docker Compose. Caddy sits in front
and handles HTTPS (free Let's Encrypt certificate, renewed automatically).

```
internet ──443──▶ Caddy ──▶ API ──┐
                                  ├──▶ PostgreSQL   (private)
                 Workers ─────────┤──▶ Redis        (private)
                                  └──▶ MailHog      (private, mock email)
```

Only ports 80 and 443 are open to the internet. Providers are mocks: email
goes to an internal MailHog, SMS and push are simulated.

---

## 1. Create a server

Any cloud provider works (DigitalOcean, AWS Lightsail / EC2, Azure, Google
Cloud, Oracle Cloud, Hetzner...). Student credit: GitHub Student Developer
Pack, Azure for Students.

- **OS:** Ubuntu 24.04 LTS
- **Size:** 2 vCPU, 2–4 GB RAM, 25 GB disk is plenty
- **Login:** SSH key (preferred) or password
- **Firewall / security group:** allow inbound **22** (SSH), **80** and **443** (TCP), and **443/UDP** (HTTP/3, optional)

Note the server's **public IP address**.

## 2. Get a domain name

HTTPS needs a domain. A free option is **DuckDNS** (duckdns.org):

1. Sign in, create a subdomain, e.g. `pingflow-yourname`.
2. Set its IP to your server's public IP and click **update ip**.

Your domain is now `pingflow-yourname.duckdns.org`. (Any domain you own works
the same: create an `A` record pointing to the server IP.)

Check it from your PC (should print the server IP):

```powershell
Resolve-DnsName pingflow-yourname.duckdns.org
```

## 3. Connect to the server

```powershell
ssh ubuntu@YOUR_SERVER_IP
```

(The user may be `root` or `azureuser` depending on the provider.)

## 4. Install Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
```

Log out (`exit`) and SSH in again so `docker` works without `sudo`. Check:

```bash
docker --version && docker compose version
```

## 5. Get the code

```bash
git clone https://github.com/shoubhit-prusty/PingFlow.git
cd PingFlow
```

## 6. Create the production settings

```bash
cp .env.production.example .env
```

Generate three secrets and put them in `.env` automatically:

```bash
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 32)/" .env
sed -i "s/^REDIS_PASSWORD=.*/REDIS_PASSWORD=$(openssl rand -hex 32)/" .env
sed -i "s/^REALTIME_TOKEN_SECRET=.*/REALTIME_TOKEN_SECRET=$(openssl rand -hex 32)/" .env
```

Set your domain (replace the example):

```bash
sed -i "s/^DOMAIN=.*/DOMAIN=pingflow-yourname.duckdns.org/" .env
```

Check nothing is empty:

```bash
grep -E '^(DOMAIN|POSTGRES_PASSWORD|REDIS_PASSWORD|REALTIME_TOKEN_SECRET)=' .env
```

`.env` holds your secrets. It is in `.gitignore`: never commit it.

## 7. Start everything

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

The first run builds the image (a few minutes). Then:

```bash
docker compose -f docker-compose.prod.yml ps
```

`api`, `postgres` and `redis` should say `healthy`; `migrate` exits after
applying migrations (that's expected). Caddy needs DNS (step 2) to be correct
to get the certificate; watch it with:

```bash
docker compose -f docker-compose.prod.yml logs -f caddy
```

## 8. Create your tenant

```bash
docker compose -f docker-compose.prod.yml exec api node scripts/create-tenant.js "QuickBite"
```

Copy the `pf_...` key it prints. It is shown once.

## 9. Check it works

Open in a browser:

- `https://pingflow-yourname.duckdns.org/health` → `"status":"ok"`
- `https://pingflow-yourname.duckdns.org/realtime-test` → paste the key, Connect

Create an in-app template and send a notification (from your PC):

```powershell
$h = @{ "X-API-Key" = "pf_YOUR_KEY" }
$base = "https://pingflow-yourname.duckdns.org"
Invoke-RestMethod -Method Post "$base/v1/templates" -Headers $h -ContentType "application/json" -Body '{"name":"hello","channel":"in_app","subject":"Hi {{name}}","body":"Your order {{orderId}} is out for delivery"}'
$h["Idempotency-Key"] = [guid]::NewGuid().ToString()
Invoke-RestMethod -Method Post "$base/v1/notifications" -Headers $h -ContentType "application/json" -Body '{"user":{"id":"cust_1"},"channels":["in_app"],"template":"hello","data":{"name":"Asha","orderId":"QB-1"}}'
```

The notification appears on the realtime-test page within a second.

---

## Day-to-day operations

| Task | Command (on the server, in `~/PingFlow`) |
|---|---|
| Status | `docker compose -f docker-compose.prod.yml ps` |
| Logs (API) | `docker compose -f docker-compose.prod.yml logs -f --tail 100 api` |
| Logs (workers) | `docker compose -f docker-compose.prod.yml logs -f --tail 100 workers` |
| Deploy a new version | `git pull && docker compose -f docker-compose.prod.yml up -d --build` |
| Restart one service | `docker compose -f docker-compose.prod.yml restart workers` |
| Stop everything (keeps data) | `docker compose -f docker-compose.prod.yml down` |

Deploying a new version restarts containers gracefully: Docker sends SIGTERM,
the API finishes in-flight requests and closes WebSockets (clients
reconnect), and workers finish in-flight jobs (`stop_grace_period`).
Migrations run automatically before the API starts.

### Backups

Database backup to a file:

```bash
mkdir -p ~/backups
docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U pingflow pingflow | gzip > ~/backups/pingflow-$(date +%F).sql.gz
```

Every night at 03:00 (run `crontab -e` and add this line):

```
0 3 * * * cd ~/PingFlow && docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U pingflow pingflow | gzip > ~/backups/pingflow-$(date +\%F).sql.gz
```

Copy backups off the server now and then (a backup on the same disk doesn't
survive losing the server).

Restore:

```bash
gunzip -c ~/backups/pingflow-2026-12-01.sql.gz | docker compose -f docker-compose.prod.yml exec -T postgres psql -U pingflow pingflow
```

### Security checklist

- Only 22, 80 and 443 open in the provider's firewall. Optionally also on the
  server: `sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable`
  (Docker-published ports bypass ufw, which is why the compose file publishes
  only Caddy's).
- Log in with SSH keys and disable password login.
- `/metrics` is blocked at Caddy; the admin chaos switch is disabled in production.
- Keep the server updated: `sudo apt update && sudo apt upgrade -y`.

### Troubleshooting

| Symptom | Likely cause |
|---|---|
| Browser can't reach the site | Ports 80/443 not open in the provider's firewall, or DNS not pointing at the server yet |
| Certificate error / Caddy logs "challenge failed" | DNS points elsewhere, or port 80 is blocked (Let's Encrypt checks over port 80) |
| `required variable ... is missing a value` | A value in `.env` is empty, or you're not in the `PingFlow` folder |
| `api` not healthy | `docker compose -f docker-compose.prod.yml logs api` shows the config or connection error |
| Out of memory during build | Use a 2 GB+ server, or add swap |
