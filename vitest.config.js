import { defineConfig } from 'vitest/config';

// Tests use their own database (pingflow_test) on the same Postgres server,
// so running tests never touches development data.
try {
  process.loadEnvFile();
} catch {
  // no .env: rely on the real environment (e.g. CI)
}

const devUrl = new URL(process.env.DATABASE_URL);
const testUrl = new URL(devUrl);
testUrl.pathname = '/pingflow_test';

export default defineConfig({
  test: {
    // Real env vars win over .env (process.loadEnvFile never overwrites),
    // so the app's config picks up the test database.
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'warn',
      DATABASE_URL: testUrl.toString(),
      QUEUE_PREFIX: 'pingflow-test',
      // Fast retries and timeouts so failure tests take milliseconds.
      RETRY_BASE_DELAY_MS: '20',
      RETRY_MAX_DELAY_MS: '200',
      // Must stay above a real (cold) SMTP send to MailHog, or normal sends
      // time out. 300ms was too tight: the first send of a run took longer.
      PROVIDER_TIMEOUT_MS: '1500',
      MOCK_PROVIDER_MODE: 'normal',
      MOCK_SMS_LATENCY_MS: '5',
      MOCK_PUSH_LATENCY_MS: '5',
      PRIORITY_LANES: 'true',
      REALTIME_TOKEN_SECRET: 'test-realtime-secret-0123456789abcdef0123',
      REALTIME_PUBSUB: 'true',
      WS_HEARTBEAT_MS: '60000',
      CB_FAILURE_THRESHOLD: '3',
      CB_RESET_TIMEOUT_MS: '300',
      // Effectively unlimited, so normal tests never hit the limiter; the
      // rate-limit tests set tight limits on their own tenant.
      RATE_LIMIT_RPS: '100000',
      RATE_LIMIT_BURST: '100000',
      WORKER_METRICS_PORT: '0',
      ADMIN_TOKEN: 'test-admin-token-123456',
    },
    globalSetup: './tests/globalSetup.js',
    // Test files share one database; run them one at a time.
    fileParallelism: false,
  },
});
