import express from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { logger } from './shared/logger.js';
import { requestContext, errorHandler, notFoundHandler } from './shared/http.js';
import { metricsMiddleware } from './shared/metrics.js';
import { mountDocs } from './shared/openapi.js';
import { pingDb } from './shared/db.js';
import { pingRedis } from './shared/redis.js';
import { config } from './shared/config.js';
import { buildProviderRouter } from './modules/provider-api/index.js';
import { buildPartnerRouter } from './modules/partner-api/index.js';
import { buildAdminRouter, buildQueueDashboard } from './modules/admin-api/index.js';

/**
 * @typedef {object} AppOptions
 * @property {Partial<{ provider: number, partner: number, admin: number, login: number }>} [rateLimits]
 *   per-minute limits; tests lower them to exercise 429
 */

/**
 * Builds the Express app without listening, so tests can drive it with Supertest.
 * @param {AppOptions} [options]
 */
export function createApp(options = {}) {
  const rateLimits = { ...config.rateLimits, ...options.rateLimits };
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('query parser', 'simple');

  app.use(requestContext);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.id,
      customLogLevel: (req, res, err) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'info';
        return 'debug';
      },
      serializers: {
        req: (req) => ({ id: req.id, method: req.method, url: req.url }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(helmet());
  app.use(metricsMiddleware);

  app.get('/v1/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/v1/ready', async (req, res) => {
    const checks = {};
    const results = await Promise.allSettled([pingDb(), pingRedis()]);
    checks.database = results[0].status === 'fulfilled' ? 'ok' : 'unavailable';
    checks.redis = results[1].status === 'fulfilled' ? 'ok' : 'unavailable';
    const ready = Object.values(checks).every((value) => value === 'ok');
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unavailable', checks });
  });

  mountDocs(app);
  app.use('/admin/queues', buildQueueDashboard());

  app.use('/v1/provider', buildProviderRouter({ rateLimit: rateLimits.provider }));
  app.use(
    '/v1/admin',
    buildAdminRouter({ rateLimit: rateLimits.admin, loginRateLimit: rateLimits.login }),
  );
  app.use('/v1', buildPartnerRouter({ rateLimit: rateLimits.partner }));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
