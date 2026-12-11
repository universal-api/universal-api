import http from 'node:http';
import client from 'prom-client';
import { logger } from './logger.js';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const httpRequestDuration = new client.Histogram({
  name: 'ua_http_request_duration_seconds',
  help: 'HTTP request duration by route group, method and status',
  labelNames: ['group', 'method', 'status'],
  buckets: [0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2, 5],
  registers: [registry],
});

export const ariMessagesTotal = new client.Counter({
  name: 'ua_ari_messages_total',
  help: 'ARI messages finished by the worker, by result',
  labelNames: ['status'],
  registers: [registry],
});

export const ariProcessingDuration = new client.Histogram({
  name: 'ua_ari_processing_duration_seconds',
  help: 'Time to apply one ARI message',
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
  registers: [registry],
});

export const webhookDeliveriesTotal = new client.Counter({
  name: 'ua_webhook_deliveries_total',
  help: 'Webhook delivery attempts, by target type and result',
  labelNames: ['target', 'result'],
  registers: [registry],
});

export const bookingsTotal = new client.Counter({
  name: 'ua_booking_transitions_total',
  help: 'Booking state transitions, by resulting status',
  labelNames: ['status'],
  registers: [registry],
});

/** Route group of a path, kept low-cardinality for labels. */
export function routeGroup(path) {
  if (path.startsWith('/v1/provider')) return 'provider';
  if (path.startsWith('/v1/admin')) return 'admin';
  if (path.startsWith('/v1')) return 'partner';
  return 'other';
}

export function metricsMiddleware(req, res, next) {
  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    end({ group: routeGroup(req.originalUrl), method: req.method, status: res.statusCode });
  });
  next();
}

/**
 * /metrics on an internal port that is never published outside the network.
 * @param {number} port 0 disables it
 */
export function startMetricsServer(port) {
  if (!port) return null;
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': registry.contentType });
    res.end(await registry.metrics());
  });
  server.listen(port, () => logger.info({ port }, 'metrics server listening'));
  return server;
}
