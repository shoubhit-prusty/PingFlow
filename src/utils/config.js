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
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  SMTP_HOST: z.string().default('localhost'),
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
