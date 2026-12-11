import { prisma, lockProperty } from '../../shared/db.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';
import { formatCents, toCents, money } from '../../shared/money.js';
import { todayIn, toDbDate } from '../../shared/dates.js';
import { notAvailable, priceChanged, validationError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { bookingsTotal } from '../../shared/metrics.js';
import * as ari from '../ari/index.js';
import * as catalog from '../catalog/index.js';
import * as delivery from '../delivery/index.js';
import * as mapping from '../mapping/index.js';
import { STATUS } from './booking.states.js';
import { idempotent } from './idempotency.js';
import { WITH_ROOMS, bookingCreatedEvent, toBookingView } from './views.js';

const sameAges = (a = [], b = []) =>
  a.length === b.length &&
  [...a].sort((x, y) => x - y).every((age, i) => age === [...b].sort((x, y) => x - y)[i]);

/** The request must book exactly what the offer priced. */
function assertMatchesOffer(offer, input) {
  const fields = [];
  if (input.rooms.length !== offer.rooms) {
    fields.push({ path: 'body.rooms', message: `the offer is for ${offer.rooms} room(s)` });
  }
  input.rooms.forEach((room, i) => {
    if (room.adults !== offer.adults) {
      fields.push({
        path: `body.rooms.${i}.adults`,
        message: `the offer is for ${offer.adults} adult(s) per room`,
      });
    }
    if (!sameAges(room.childAges, offer.childAges)) {
      fields.push({
        path: `body.rooms.${i}.childAges`,
        message: 'must match the childAges of the search',
      });
    }
  });
  if (input.expectedTotal.currency !== offer.currency) {
    fields.push({
      path: 'body.expectedTotal.currency',
      message: `the offer is in ${offer.currency}`,
    });
  }
  if (fields.length > 0) throw validationError('The booking does not match the offer', { fields });
}

/**
 * POST /bookings. Inside one transaction, under the hotel's lock and with the stay's
 * availability rows locked in date order: re-check availability and price with the same
 * rules as search, hold the rooms, store the booking and the booking.created delivery.
 * @param {string} partnerId
 * @param {string} idempotencyKey
 * @param {object} input CreateBookingInput
 * @returns {Promise<{ status: number, body: object, replayed: boolean }>}
 */
export function createBooking(partnerId, idempotencyKey, input) {
  return idempotent(partnerId, idempotencyKey, { operation: 'create', ...input }, async () => {
    const offer = ari.verifyOffer(input.offerId);
    assertMatchesOffer(offer, input);
    const expectedCents = toCents(input.expectedTotal.amount);

    const { booking, deliveryId } = await prisma.$transaction(async (tx) => {
      // The hotel lock comes first, as in ARI processing and product sync, so the three never
      // deadlock and the product cannot change while it is booked.
      await lockProperty(tx, offer.propertyId);
      const [property] = await catalog.listSellableProducts([offer.propertyId], tx);
      const roomType = property?.roomTypes.find((rt) => rt.id === offer.roomTypeId);
      const ratePlan = property?.ratePlans.find((rp) => rp.id === offer.ratePlanId);
      if (!roomType || !ratePlan || !ratePlan.roomTypeIds.includes(roomType.id)) {
        throw notAvailable('This room is no longer sold', { reason: 'product_unavailable' });
      }
      if (offer.checkIn < todayIn(property.timezone)) {
        throw notAvailable('The check-in date has passed', { reason: 'check_in_passed' });
      }
      const connection = await mapping.findActiveConnection(property.id, tx);
      if (!connection)
        throw notAvailable('This hotel is not connected', { reason: 'product_unavailable' });

      await ari.lockStayAvailability(tx, roomType.id, offer.checkIn, offer.checkOut);
      const rows = await ari.loadStayRows(
        {
          roomTypeIds: [roomType.id],
          checkIn: offer.checkIn,
          checkOut: offer.checkOut,
          adults: offer.adults,
        },
        tx,
      );
      const key = `${roomType.id}|${ratePlan.id}`;
      const result = ari.evaluateStay({
        roomType,
        ratePlan,
        checkIn: offer.checkIn,
        checkOut: offer.checkOut,
        adults: offer.adults,
        children: offer.childAges.length,
        rooms: offer.rooms,
        availability: rows.availability.get(roomType.id)?.byDate ?? new Map(),
        rates: rows.rates.get(key)?.byDate ?? new Map(),
        restrictions: rows.restrictions.get(key)?.byDate ?? new Map(),
      });
      if (!result.ok) {
        throw notAvailable('The room is not available for this stay any more', {
          reason: result.reason,
          ...(result.date ? { date: result.date } : {}),
        });
      }
      if (result.totalCents !== expectedCents) {
        throw priceChanged('The price changed since the search', {
          expectedTotal: input.expectedTotal,
          currentTotal: money(result.totalCents, ratePlan.currency),
        });
      }

      await ari.adjustAvailability(tx, roomType.id, offer.checkIn, offer.checkOut, -offer.rooms);

      const at = now();
      const id = newId('bk');
      const nightlyPrices = result.nightly.map((night) => ({
        date: night.date,
        amount: formatCents(night.cents),
      }));
      const created = await tx.booking.create({
        data: {
          id,
          partnerId,
          propertyId: property.id,
          connectionId: connection.id,
          providerId: connection.providerId,
          roomTypeId: roomType.id,
          ratePlanId: ratePlan.id,
          status: STATUS.pending,
          checkIn: toDbDate(offer.checkIn),
          checkOut: toDbDate(offer.checkOut),
          adults: offer.adults,
          childAges: offer.childAges,
          roomsCount: offer.rooms,
          totalAmount: formatCents(result.totalCents),
          currency: ratePlan.currency,
          partnerReference: input.partnerReference ?? null,
          specialRequests: input.specialRequests ?? null,
          cancellationPolicy: ratePlan.cancellationPolicy,
          statusChangedAt: at,
          createdAt: at,
          rooms: {
            create: input.rooms.map((room, position) => ({
              id: newId('bkr'),
              position,
              guestName: room.guestName,
              adults: room.adults,
              childAges: room.childAges ?? [],
              nightlyPrices,
            })),
          },
          events: {
            create: {
              id: newId('bke'),
              type: 'created',
              actor: `partner:${partnerId}`,
              data: {
                offerExpiresAt: offer.expiresAt.toISOString(),
                total: formatCents(result.totalCents),
              },
              createdAt: at,
            },
          },
        },
        include: WITH_ROOMS,
      });
      const deliveryId = await delivery.enqueueDelivery(tx, {
        targetType: 'provider',
        targetId: connection.providerId,
        event: 'booking.created',
        payload: await bookingCreatedEvent(created, tx),
        bookingId: id,
      });
      return { booking: created, deliveryId };
    });

    await delivery.dispatch(deliveryId);
    bookingsTotal.inc({ status: STATUS.pending });
    logger.info({ bookingId: booking.id, partnerId }, 'booking created');
    return { status: 201, body: await toBookingView(booking) };
  });
}
