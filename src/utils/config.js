import { z } from 'zod';

// Load .env into process.env (built into Node 20.12+, no dotenv needed).
// Real environment variables win over .env, and a missing .env is fine
// (in Docker/CI the variables come from the environment directly).
try {
  process.loadEnvFile();
} catch {
  // no .env file: rely on the real environment
}

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  // 'pretty' (dev terminal) or 'json' (containers, log shippers, load tests).
  LOG_FORMAT: z.enum(['pretty', 'json']).default('pretty'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  // An IP, not 'localhost': Nodemailer resolves hostnames with real DNS
  // queries first, and a slow network DNS server made the first send of a
  // process take seconds (see PROBLEMS.md).
  SMTP_HOST: z.string().default('127.0.0.1'),
  SMTP_PORT: z.coerce.number().int().positive().default(1025),
  SMTP_FROM: z.string().default('PingFlow <no-reply@pingflow.local>'),
  // Namespaces queue keys in Redis, so tests ('pingflow-test') never share
  // jobs with a dev worker ('pingflow').
  QUEUE_PREFIX: z.string().default('pingflow'),

  PG_POOL_MAX: z.coerce.number().int().positive().default(10),

  // Priority lanes: 'critical' / 'default' / 'bulk' get separate queues (and
  // workers) at every stage. 'false' = one shared FIFO queue per stage, which
  // exists so the benchmark can show the difference.
  PRIORITY_LANES: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Concurrent jobs per queue per worker process.
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),

  // Retries: attempt 1 + up to 4 retries, then the dead-letter queue.
  DELIVERY_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
  RETRY_BASE_DELAY_MS: z.coerce.number().int().positive().default(1000),
  RETRY_MAX_DELAY_MS: z.coerce.number().int().positive().default(60000),
  // A provider call taking longer than this counts as failed (and is retried).
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),

  // Mock providers' starting mode: normal | fail | flaky | slow.
  // Each channel can be changed at runtime through the admin endpoint.
  MOCK_PROVIDER_MODE: z.enum(['normal', 'fail', 'flaky', 'slow']).default('normal'),
  // Simulated network time of the SMS / push mocks.
  MOCK_SMS_LATENCY_MS: z.coerce.number().int().min(0).default(50),
  MOCK_PUSH_LATENCY_MS: z.coerce.number().int().min(0).default(30),
  // Real-time (WebSocket) delivery of in-app notifications.
  // Signs the short-lived tokens browsers use to open a WebSocket.
  REALTIME_TOKEN_SECRET: z.string().min(32),
  REALTIME_TOKEN_TTL_S: z.coerce.number().int().positive().default(900),
  // true: fan out through Redis Pub/Sub so EVERY instance can reach its users.
  // false: deliver only to sockets in the same process (the multi-instance bug,
  // kept switchable for the demo).
  REALTIME_PUBSUB: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Run ALL background work (outbox relay, router, delivery workers) inside
  // the API process. For hosts without background workers (free PaaS plans).
  EMBED_ALL_WORKERS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // How the mock email providers "send": 'smtp' (MailHog) or 'store' (kept in
  // a Redis list like SMS/push; for hosts with no SMTP server).
  EMAIL_TRANSPORT: z.enum(['smtp', 'store']).default('smtp'),
  // Run the in-app delivery worker inside the API process (small deployments
  // and the multi-instance demo). Normally the worker process does it.
  EMBED_INAPP_WORKER: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  WS_HEARTBEAT_MS: z.coerce.number().int().positive().default(30000),
  // A client whose unsent data passes this is too slow: disconnect it. It
  // will reconnect and catch up from the inbox table.
  WS_MAX_BUFFERED_BYTES: z.coerce.number().int().positive().default(1024 * 1024),
  WS_REPLAY_LIMIT: z.coerce.number().int().positive().default(500),

  // Circuit breaker per provider: open after N consecutive failures, try one
  // request again after the cooldown.
  CB_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  CB_RESET_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),

  // Per-tenant token bucket (defaults; tenants can override in the DB).
  RATE_LIMIT_RPS: z.coerce.number().positive().default(20),
  RATE_LIMIT_BURST: z.coerce.number().int().positive().default(40),

  // Longest digest window a request may ask for.
  DIGEST_MAX_WINDOW_SEC: z.coerce.number().int().positive().default(3600),

  // Background processes serve Prometheus metrics on this port (0 = off).
  WORKER_METRICS_PORT: z.coerce.number().int().min(0).default(9101),
  // On shutdown, report unhealthy for this long BEFORE closing, so a load
  // balancer stops sending traffic first. 0 in dev; ~5000 behind a real LB.
  SHUTDOWN_DRAIN_MS: z.coerce.number().int().min(0).default(0),

  // Serve GET /metrics. Turn off where nothing in front of the API can block it
  // from the public (e.g. a PaaS without a reverse proxy): it reveals internals.
  METRICS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  // Serve the /realtime-test demo page even in production (a public demo
  // deployment). The admin chaos switch stays off in production regardless.
  DEMO_PAGE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  // Enables /admin/* routes when set. Never enabled in production.
  ADMIN_TOKEN: z.string().min(16).optional(),
});

const parsed = schema.safeParse(process.env);

// Fail fast: a bad config should stop the app at boot with a clear message,
// not cause a confusing error minutes later on the first request.
if (!parsed.success) {
  const problems = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  console.error(`Invalid environment configuration:\n${problems}`);
  process.exit(1);
}

export const config = Object.freeze(parsed.data);
