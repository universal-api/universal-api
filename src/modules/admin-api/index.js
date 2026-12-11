import express from 'express';
import { openApiValidator } from '../../shared/openapi.js';
import { notFoundHandler } from '../../shared/http.js';
import { prisma } from '../../shared/db.js';
import { invalidState } from '../../shared/errors.js';
import * as access from '../access/index.js';
import * as audit from '../audit/index.js';
import * as bookings from '../bookings/index.js';
import * as catalog from '../catalog/index.js';
import * as certification from '../certification/index.js';
import * as delivery from '../delivery/index.js';
import * as mapping from '../mapping/index.js';
import * as partners from '../partners/index.js';
import * as sync from '../sync/index.js';
import { buildQueueDashboard } from './queue-dashboard.js';

export { buildQueueDashboard };

const LOGIN_PATH = '/auth/login';

/** Run a middleware on every path except staff login. */
function exceptLogin(middleware) {
  return (req, res, next) => (req.path === LOGIN_PATH ? next() : middleware(req, res, next));
}

function onlyLogin(middleware) {
  return (req, res, next) => (req.path === LOGIN_PATH ? middleware(req, res, next) : next());
}

/** Staff view of properties: catalog rows plus the current connection from mapping. */
async function withConnections(properties) {
  const connections = await mapping.connectionsByProperty(properties.map((p) => p.id));
  return properties.map((property) => {
    const connection = connections.get(property.id);
    return {
      ...property,
      connection: connection
        ? {
            id: connection.id,
            providerId: connection.providerId,
            propertyCode: connection.propertyCode,
            status: connection.status,
          }
        : null,
    };
  });
}

/**
 * Admin API (/v1/admin/...), used by staff through Swagger UI or Postman.
 * @param {{ rateLimit: number, loginRateLimit: number }} options
 */
export function buildAdminRouter({ rateLimit, loginRateLimit }) {
  const router = express.Router();
  const adminOnly = access.requireAdminRole();
  const actor = access.actorOf;

  router.use(onlyLogin(access.rateLimitPerIp('login', loginRateLimit)));
  router.use(exceptLogin(access.authenticateStaff()));
  router.use(exceptLogin(access.rateLimitPerPrincipal('admin', rateLimit)));
  router.use(express.json({ limit: '256kb' }));
  router.use(openApiValidator('admin'));

  router.post(LOGIN_PATH, async (req, res) => {
    res.json(await access.login(req.body.email, req.body.password));
  });

  // Accounts
  router.get('/providers', async (req, res) => {
    res.json(await mapping.listProviders(req.query));
  });
  router.post('/providers', adminOnly, async (req, res) => {
    res.status(201).json(await mapping.createProvider(req.body, { actor: actor(req) }));
  });
  router.post('/providers/:id/keys', adminOnly, async (req, res) => {
    const input = { ownerType: 'provider', ownerId: req.params.id, ...req.body };
    res.status(201).json(await access.issueApiKey(input, { actor: actor(req) }));
  });
  router.get('/partners', async (req, res) => {
    res.json(await partners.listPartners(req.query));
  });
  router.post('/partners', adminOnly, async (req, res) => {
    res.status(201).json(await partners.createPartner(req.body, { actor: actor(req) }));
  });
  router.post('/partners/:id/keys', adminOnly, async (req, res) => {
    const input = { ownerType: 'partner', ownerId: req.params.id, ...req.body };
    res.status(201).json(await access.issueApiKey(input, { actor: actor(req) }));
  });
  router.post('/keys/:id/revoke', adminOnly, async (req, res) => {
    res.json(await access.revokeApiKey(req.params.id, { actor: actor(req) }));
  });

  // Properties
  router.get('/properties', async (req, res) => {
    const page = await catalog.listPropertiesForAdmin(req.query);
    res.json({ data: await withConnections(page.data), nextCursor: page.nextCursor });
  });
  router.post('/properties/:id/activate', adminOnly, async (req, res) => {
    const property = await catalog.setPropertyStatus(req.params.id, 'active', {
      actor: actor(req),
    });
    res.json((await withConnections([property]))[0]);
  });
  router.post('/properties/:id/suspend', adminOnly, async (req, res) => {
    const property = await catalog.setPropertyStatus(req.params.id, 'suspended', {
      actor: actor(req),
    });
    res.json((await withConnections([property]))[0]);
  });
  router.patch('/properties/:id/content', adminOnly, async (req, res) => {
    const property = await catalog.updatePropertyContent(req.params.id, req.body, {
      actor: actor(req),
    });
    res.json((await withConnections([property]))[0]);
  });

  // Sync
  router.get('/connections/:id', async (req, res) => {
    const connection = await mapping.getConnectionDetails(req.params.id);
    res.json({ ...connection, messageCounts: await sync.countMessagesByStatus(connection.id) });
  });
  router.get('/messages', async (req, res) => {
    res.json(await sync.listMessages(req.query));
  });
  router.post('/messages/:id/retry', async (req, res) => {
    res.status(202).json(await sync.retryMessage(req.params.id, { actor: actor(req) }));
  });

  router.post('/connections/:id/resync', async (req, res) => {
    const connection = await mapping.getConnection(req.params.id);
    if (connection.status !== 'active') {
      throw invalidState('Only an active connection can be resynced', {
        status: connection.status,
      });
    }
    const deliveryId = await prisma.$transaction(async (tx) => {
      const id = await delivery.enqueueDelivery(tx, {
        targetType: 'provider',
        targetId: connection.providerId,
        event: 'resync.requested',
        payload: {
          event: 'resync.requested',
          propertyCode: connection.propertyCode,
          requestedAt: new Date().toISOString(),
        },
      });
      await audit.recordAudit(tx, {
        actor: actor(req),
        action: 'connection.resync',
        entity: 'connection',
        entityId: connection.id,
        after: { deliveryId: id },
      });
      return id;
    });
    await delivery.dispatch(deliveryId);
    res.status(202).json({ deliveryId });
  });

  // Bookings and deliveries
  router.get('/bookings', async (req, res) => {
    res.json(await bookings.listBookingsForAdmin(req.query));
  });
  router.get('/webhook-deliveries', async (req, res) => {
    res.json(await delivery.listDeliveries(req.query));
  });
  router.post('/webhook-deliveries/:id/retry', async (req, res) => {
    res.status(202).json(await delivery.retryDelivery(req.params.id, { actor: actor(req) }));
  });

  // Alerts: most severe first, then oldest first.
  router.get('/alerts', async (_req, res) => {
    const alerts = [
      ...(await sync.failedMessageAlerts()),
      ...(await delivery.failedDeliveryAlerts()),
      ...(await bookings.ackTimeoutAlerts()),
      ...(await mapping.connectionHealthAlerts()),
    ];
    const rank = { critical: 0, warning: 1 };
    alerts.sort((a, b) => rank[a.severity] - rank[b.severity] || a.since.localeCompare(b.since));
    res.json({ data: alerts });
  });

  // Monitoring
  // Certification
  router.get('/certifications', async (req, res) => {
    res.json(await certification.listCertifications(req.query));
  });
  router.post('/certifications', adminOnly, async (req, res) => {
    res.status(201).json(await certification.startCertification(req.body, { actor: actor(req) }));
  });
  router.get('/certifications/:id', async (req, res) => {
    res.json(await certification.getCertification(req.params.id));
  });
  router.patch('/certifications/:id/cases/:caseCode', adminOnly, async (req, res) => {
    res.json(
      await certification.recordCase(req.params.id, req.params.caseCode, req.body, {
        actor: actor(req),
      }),
    );
  });

  router.get('/audit-logs', async (req, res) => {
    res.json(await audit.listAuditLogs(req.query));
  });

  router.use(notFoundHandler);
  return router;
}
