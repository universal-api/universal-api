/**
 * Process configuration, read once from the environment and validated at startup.
 * Every problem is collected so a misconfigured deploy fails with one clear message.
 */

const APP_ENVS = ['development', 'test', 'sandbox', 'production'];
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

export class ConfigError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * @param {Record<string, string | undefined>} env
 */
export function loadConfig(env = process.env) {
  const problems = [];

  const str = (name, fallback) => {
    const value = env[name];
    if (value === undefined || value === '') {
      if (fallback === undefined) problems.push(`${name} is required`);
      return fallback;
    }
    return value;
  };

  const int = (name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer between ${min} and ${max}`);
      return fallback;
    }
    return value;
  };

  const oneOf = (name, allowed, fallback) => {
    const value = str(name, fallback);
    if (value !== undefined && !allowed.includes(value)) {
      problems.push(`${name} must be one of ${allowed.join(', ')}`);
    }
    return value;
  };

  const secret = (name, minLength) => {
    const value = str(name);
    if (value !== undefined && value.length < minLength) {
      problems.push(`${name} must be at least ${minLength} characters`);
    }
    return value;
  };

  const encryptionKey = () => {
    const value = str('APP_ENCRYPTION_KEY');
    if (value === undefined) return undefined;
    const key = /^[0-9a-fA-F]{64}$/.test(value)
      ? Buffer.from(value, 'hex')
      : Buffer.from(value, 'base64');
    if (key.length !== 32) {
      problems.push('APP_ENCRYPTION_KEY must be 32 bytes, as 64 hex characters or base64');
      return undefined;
    }
    return key;
  };

  const schedule = (name, fallback) => {
    const raw = str(name, fallback);
    const values = String(raw)
      .split(',')
      .map((part) => Number(part.trim()));
    if (values.length === 0 || values.some((v) => !Number.isInteger(v) || v <= 0)) {
      problems.push(`${name} must be a comma list of positive integers (seconds)`);
      return [];
    }
    return values;
  };

  const appEnv = oneOf('APP_ENV', APP_ENVS, 'development');

  const config = {
    appEnv,
    isProduction: appEnv === 'production',
    isTest: appEnv === 'test',
    port: int('PORT', 3000, { min: 1, max: 65535 }),
    metricsPort: int('METRICS_PORT', 9091, { min: 0, max: 65535 }),
    workerMetricsPort: int('WORKER_METRICS_PORT', 9092, { min: 0, max: 65535 }),
    logLevel: oneOf('LOG_LEVEL', LOG_LEVELS, 'info'),
    trustProxy: int('TRUST_PROXY_HOPS', 0, { min: 0, max: 10 }),

    databaseUrl: str('DATABASE_URL'),
    dbPoolMax: int('DB_POOL_MAX', 10, { min: 1, max: 200 }),
    redisUrl: str('REDIS_URL'),
    queuePrefix: str('QUEUE_PREFIX', 'ua'),

    encryptionKey: encryptionKey(),
    offerSigningKey: secret('OFFER_SIGNING_KEY', 32),
    jwtSecret: secret('JWT_SECRET', 32),

    offerTtlMinutes: int('OFFER_TTL_MINUTES', 30, { min: 1, max: 1440 }),
    staffTokenTtlMinutes: 15,

    rateLimits: {
      provider: int('RATE_LIMIT_PROVIDER_PER_MIN', 1200, { min: 1 }),
      partner: int('RATE_LIMIT_PARTNER_PER_MIN', 600, { min: 1 }),
      admin: int('RATE_LIMIT_ADMIN_PER_MIN', 300, { min: 1 }),
      login: int('RATE_LIMIT_LOGIN_PER_MIN', 20, { min: 1 }),
    },

    ari: {
      maxItemsPerMessage: int('ARI_MAX_ITEMS_PER_MESSAGE', 5000, { min: 1 }),
      maxRangeDays: int('ARI_MAX_RANGE_DAYS', 750, { min: 1 }),
      processAttempts: int('ARI_PROCESS_ATTEMPTS', 5, { min: 1, max: 20 }),
      sweepAfterSeconds: int('ARI_SWEEP_AFTER_SECONDS', 60, { min: 5 }),
      workerConcurrency: int('ARI_WORKER_CONCURRENCY', 8, { min: 1, max: 64 }),
    },

    horizonMinDays: int('HORIZON_MIN_DAYS', 360, { min: 1 }),
    staleConnectionHours: int('STALE_CONNECTION_HOURS', 24, { min: 1 }),

    webhooks: {
      retrySchedule: schedule('WEBHOOK_RETRY_SCHEDULE', '10,30,120,600,1800,3600,10800,21600'),
      timeoutMs: int('WEBHOOK_TIMEOUT_MS', 10000, { min: 100 }),
      workerConcurrency: int('WEBHOOK_WORKER_CONCURRENCY', 16, { min: 1, max: 128 }),
      sweepAfterSeconds: int('WEBHOOK_SWEEP_AFTER_SECONDS', 60, { min: 5 }),
    },

    sentryDsn: str('SENTRY_DSN', ''),
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze(config);
}

function loadOrExit() {
  try {
    return loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

/** @type {ReturnType<typeof loadConfig>} */
export const config = loadOrExit();
