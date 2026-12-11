import { defineConfig } from 'vitest/config';
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');

// Tests never touch the development database or queues.
const testEnv = {
  APP_ENV: 'test',
  LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
  DATABASE_URL:
    process.env.TEST_DATABASE_URL ?? 'postgresql://ua:ua@localhost:5432/universal_api_test',
  REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:6379',
  QUEUE_PREFIX: 'ua-test',
  METRICS_PORT: '0',
  APP_ENCRYPTION_KEY: process.env.APP_ENCRYPTION_KEY ?? '0'.repeat(64),
  OFFER_SIGNING_KEY: process.env.OFFER_SIGNING_KEY ?? 'test-offer-signing-key-0123456789abcdef',
  JWT_SECRET: process.env.JWT_SECRET ?? 'test-jwt-secret-0123456789abcdef0123456789',
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.js'],
          env: testEnv,
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.js'],
          env: testEnv,
          globalSetup: ['tests/integration/global-setup.js'],
          // One shared database: files run one after another.
          fileParallelism: false,
          testTimeout: 20_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'e2e',
          include: ['tests/e2e/**/*.test.js'],
          env: { ...testEnv, QUEUE_PREFIX: 'ua-e2e', WEBHOOK_RETRY_SCHEDULE: '1,1,1,1,1,1,1,1' },
          globalSetup: ['tests/integration/global-setup.js'],
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
