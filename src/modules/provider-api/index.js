import express from 'express';
import { openApiValidator } from '../../shared/openapi.js';
import { notFoundHandler } from '../../shared/http.js';
import * as access from '../access/index.js';
import * as bookings from '../bookings/index.js';
import * as mapping from '../mapping/index.js';
import * as sync from '../sync/index.js';

/**
 * Provider API (/v1/provider/...), used by channel managers. The CM is the owner of the key;
 * every query below is scoped by it (D11).
 * @param {{ rateLimit: number }} options
 */
export function buildProviderRouter({ rateLimit }) {
  const router = express.Router();
  router.use(access.authenticateApiKey('provider'));
  router.use(access.requireScope('provider:write'));
  router.use(access.rateLimitPerPrincipal('provider', rateLimit));
  // ARI messages may be large; everything else stays small.
  router.use('/properties/:propertyCode/ari', express.json({ limit: '5mb' }));
  router.use(express.json({ limit: '256kb' }));
  router.use(openApiValidator('provider'));

  const providerId = (req) => req.auth.ownerId;

  router.put('/properties/:propertyCode', async (req, res) => {
    res.json(await mapping.upsertProperty(providerId(req), req.params.propertyCode, req.body));
  });

  router.delete('/properties/:propertyCode', async (req, res) => {
    res.json(await mapping.disconnectProperty(providerId(req), req.params.propertyCode));
  });

  router.get('/properties/:propertyCode/status', async (req, res) => {
    res.json(await mapping.getPropertySyncStatus(providerId(req), req.params.propertyCode));
  });

  router.put('/properties/:propertyCode/room-types', async (req, res) => {
    res.json(
      await mapping.replaceRoomTypes(providerId(req), req.params.propertyCode, req.body.roomTypes),
    );
  });

  router.put('/properties/:propertyCode/rate-plans', async (req, res) => {
    res.json(
      await mapping.replaceRatePlans(providerId(req), req.params.propertyCode, req.body.ratePlans),
    );
  });

  router.post('/properties/:propertyCode/ari', async (req, res) => {
    const { duplicate, message } = await sync.receiveAriMessage(
      providerId(req),
      req.params.propertyCode,
      req.body,
    );
    res.status(duplicate ? 200 : 202).json(message);
  });

  router.get('/messages/:id', async (req, res) => {
    res.json(await sync.getMessageForProvider(providerId(req), req.params.id));
  });

  // Bookings: pull fallback and acks.
  router.get('/bookings', async (req, res) => {
    res.json(await bookings.listPendingForProvider(providerId(req), req.query));
  });

  router.post('/bookings/:bookingId/ack', async (req, res) => {
    res.json(await bookings.ackBooking(providerId(req), req.params.bookingId, req.body));
  });

  router.use(notFoundHandler);
  return router;
}
