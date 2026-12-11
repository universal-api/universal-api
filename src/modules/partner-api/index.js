import express from 'express';
import { openApiValidator } from '../../shared/openapi.js';
import { notFoundHandler } from '../../shared/http.js';
import * as access from '../access/index.js';
import * as ari from '../ari/index.js';
import * as bookings from '../bookings/index.js';
import * as catalog from '../catalog/index.js';

/**
 * Partner API (/v1/...), used by B2B platforms. The partner is the owner of the key.
 * @param {{ rateLimit: number }} options
 */
export function buildPartnerRouter({ rateLimit }) {
  const router = express.Router();
  router.use(access.authenticateApiKey('partner'));
  router.use(access.rateLimitPerPrincipal('partner', rateLimit));
  router.use(express.json({ limit: '256kb' }));
  router.use(openApiValidator('partner'));

  // Content and search (D8: every active hotel is visible to every active partner).
  const read = access.requireScope('partner:read');
  router.get('/properties', read, async (req, res) => {
    res.json(await catalog.listVisibleProperties(req.query));
  });
  router.get('/properties/:propertyId', read, async (req, res) => {
    res.json(await catalog.getVisibleProperty(req.params.propertyId));
  });
  router.get('/properties/:propertyId/ari', read, async (req, res) => {
    res.json(await ari.getAriCalendar(req.params.propertyId, req.query.from, req.query.to));
  });
  router.get('/availability', read, async (req, res) => {
    res.json(await ari.searchAvailability(ari.parseSearch(req.query)));
  });

  // Bookings
  const book = access.requireScope('partner:book');
  const partnerId = (req) => req.auth.ownerId;
  router.get('/bookings', read, async (req, res) => {
    res.json(await bookings.listBookingsForPartner(partnerId(req), req.query));
  });
  router.post('/bookings', book, async (req, res) => {
    const result = await bookings.createBooking(
      partnerId(req),
      req.get('Idempotency-Key'),
      req.body,
    );
    if (result.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  });
  router.get('/bookings/:bookingId', read, async (req, res) => {
    res.json(await bookings.getBookingForPartner(partnerId(req), req.params.bookingId));
  });
  router.post('/bookings/:bookingId/cancel', book, async (req, res) => {
    const result = await bookings.cancelBooking(
      partnerId(req),
      req.get('Idempotency-Key'),
      req.params.bookingId,
      req.body ?? {},
    );
    if (result.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  });

  router.use(notFoundHandler);
  return router;
}
