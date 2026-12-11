import { prisma, lockProperty } from '../../shared/db.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';
import { formatCents, toCents } from '../../shared/money.js';
import { fromDbDate, todayIn } from '../../shared/dates.js';
import { invalidState, notFound, validationError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { bookingsTotal } from '../../shared/metrics.js';
import * as ari from '../ari/index.js';
import * as catalog from '../catalog/index.js';
import * as delivery from '../delivery/index.js';
import { STATUS, assertTransition } from './booking.states.js';
import { idempotent } from './idempotency.js';
import { WITH_ROOMS, bookingCancelledEvent, partnerEvent, toBookingView } from './views.js';

const DEFAULT_REJECTION = 'Rejected by the hotel';

/** Lock one booking row of this owner and load it; 404 for anyone else's booking. */
async function lockBooking(tx, id, owner) {
  const column = owner.providerId ? 'provider_id' : 'partner_id';
  const ownerId = owner.providerId ?? owner.partnerId;
  const rows =
    column === 'provider_id'
      ? await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${id} AND provider_id = ${ownerId} FOR UPDATE`
      : await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${id} AND partner_id = ${ownerId} FOR UPDATE`;
  if (rows.length === 0) throw notFound('Booking not found');
  return tx.booking.findUnique({ where: { id }, include: WITH_ROOMS });
}

/**
 * Apply a status change, record the event and queue the partner webhook.
 * @returns {Promise<{ booking: any, deliveryId: string | null }>}
 */
async function transition(
  tx,
  booking,
  to,
  { data = {}, event, actor, eventData = {}, webhook, reason },
) {
  assertTransition(booking.status, to);
  const at = now();
  const updated = await tx.booking.update({
    where: { id: booking.id },
    data: {
      ...data,
      status: to,
      statusChangedAt: at,
      events: { create: { id: newId('bke'), type: event, actor, data: eventData, createdAt: at } },
    },
    include: WITH_ROOMS,
  });
  const deliveryId = webhook
    ? await delivery.enqueueDelivery(tx, {
        targetType: 'partner',
        targetId: booking.partnerId,
        event: webhook,
        payload: partnerEvent(webhook, updated, { reason }),
        bookingId: booking.id,
      })
    : null;
  return { booking: updated, deliveryId };
}

async function lastEventType(tx, bookingId) {
  const last = await tx.bookingEvent.findFirst({
    where: { bookingId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return last?.type ?? null;
}

const ackResult = (booking) => ({
  bookingId: booking.id,
  status: booking.status,
  hotelReservationCode: booking.hotelReservationCode,
});

/**
 * POST /provider/bookings/{id}/ack. Repeating an ack that already took effect is a no-op;
 * an ack that contradicts the current state is 409 invalid_state.
 * @param {string} providerId
 * @param {string} bookingId
 * @param {{ type: 'create' | 'cancel', result: 'confirmed' | 'rejected',
 *   reservationCode?: string, reason?: string, message?: string }} input
 */
export async function ackBooking(providerId, bookingId, input) {
  const actor = `provider:${providerId}`;
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockBooking(tx, bookingId, { providerId });
    const noop = { booking, deliveryId: null, changed: false };
    const conflict = () =>
      invalidState(`Cannot apply ${input.type} ${input.result} to a ${booking.status} booking`, {
        status: booking.status,
      });

    switch (`${input.type}:${input.result}`) {
      case 'create:confirmed': {
        if (booking.status !== STATUS.pending) {
          const alreadyConfirmed = [
            STATUS.confirmed,
            STATUS.cancelPending,
            STATUS.cancelled,
          ].includes(booking.status);
          const sameCode =
            !input.reservationCode || input.reservationCode === booking.hotelReservationCode;
          if (alreadyConfirmed && sameCode) return noop;
          throw conflict();
        }
        if (!input.reservationCode) {
          throw validationError('reservationCode is required to confirm a booking', {
            fields: [{ path: 'body.reservationCode', message: 'is required' }],
          });
        }
        const at = now();
        return {
          ...(await transition(tx, booking, STATUS.confirmed, {
            data: { hotelReservationCode: input.reservationCode, confirmedAt: at },
            event: 'confirmed',
            actor,
            eventData: { reservationCode: input.reservationCode, message: input.message ?? null },
            webhook: 'booking.confirmed',
          })),
          changed: true,
        };
      }
      case 'create:rejected': {
        if (booking.status === STATUS.rejected) return noop;
        if (booking.status !== STATUS.pending) throw conflict();
        const reason = input.reason || DEFAULT_REJECTION;
        // Give the held rooms back. Hotel lock first, as everywhere availability changes.
        await lockProperty(tx, booking.propertyId);
        await ari.adjustAvailability(
          tx,
          booking.roomTypeId,
          fromDbDate(booking.checkIn),
          fromDbDate(booking.checkOut),
          booking.roomsCount,
        );
        return {
          ...(await transition(tx, booking, STATUS.rejected, {
            data: { rejectionReason: reason },
            event: 'rejected',
            actor,
            eventData: { reason, message: input.message ?? null },
            webhook: 'booking.rejected',
            reason,
          })),
          changed: true,
        };
      }
      case 'cancel:confirmed': {
        if (booking.status === STATUS.cancelled) return noop;
        if (booking.status !== STATUS.cancelPending) throw conflict();
        return {
          ...(await transition(tx, booking, STATUS.cancelled, {
            data: { cancelledAt: now() },
            event: 'cancelled',
            actor,
            eventData: { message: input.message ?? null },
            webhook: 'booking.cancelled',
          })),
          changed: true,
        };
      }
      case 'cancel:rejected': {
        if (
          booking.status === STATUS.confirmed &&
          (await lastEventType(tx, booking.id)) === 'cancel_rejected'
        ) {
          return noop;
        }
        if (booking.status !== STATUS.cancelPending) throw conflict();
        const reason = input.reason || 'Cancellation refused by the hotel';
        return {
          ...(await transition(tx, booking, STATUS.confirmed, {
            data: { penaltyAmount: null },
            event: 'cancel_rejected',
            actor,
            eventData: { reason, message: input.message ?? null },
            webhook: 'booking.cancel_rejected',
            reason,
          })),
          changed: true,
        };
      }
      default:
        throw validationError('Unknown ack');
    }
  });

  if (outcome.changed) {
    await delivery.dispatch(outcome.deliveryId);
    bookingsTotal.inc({ status: outcome.booking.status });
    logger.info(
      { bookingId, status: outcome.booking.status, ack: `${input.type}:${input.result}` },
      'booking acknowledged',
    );
  }
  return ackResult(outcome.booking);
}

/**
 * Penalty for cancelling today: none up to and including the free-until date (hotel-local),
 * otherwise the policy's penalty on this booking's prices.
 */
export function penaltyFor(booking, today) {
  const nightlyCents = (booking.rooms[0]?.nightlyPrices ?? []).map((night) =>
    toCents(night.amount),
  );
  const terms = ari.cancellationTerms(
    booking.cancellationPolicy,
    fromDbDate(booking.checkIn),
    nightlyCents,
    booking.roomsCount,
    toCents(booking.totalAmount),
  );
  const free = terms.freeUntil !== null && today <= terms.freeUntil;
  return free ? 0 : terms.penalty.amountCents;
}

/**
 * POST /bookings/{id}/cancel, under the partner's Idempotency-Key. Allowed from confirmed;
 * repeating it on a booking already being cancelled returns the booking unchanged.
 * @param {string} partnerId
 * @param {string} idempotencyKey
 * @param {string} bookingId
 * @param {{ reason?: string }} input
 * @returns {Promise<{ status: number, body: object, replayed: boolean }>}
 */
export function cancelBooking(partnerId, idempotencyKey, bookingId, input = {}) {
  const request = { operation: 'cancel', bookingId, ...input };
  return idempotent(partnerId, idempotencyKey, request, async () => ({
    status: 200,
    body: await cancelNow(partnerId, bookingId, input),
  }));
}

async function cancelNow(partnerId, bookingId, input) {
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockBooking(tx, bookingId, { partnerId });
    if (booking.status === STATUS.cancelPending || booking.status === STATUS.cancelled) {
      return { booking, deliveryId: null, changed: false };
    }
    if (booking.status !== STATUS.confirmed) {
      throw invalidState(`A ${booking.status} booking cannot be cancelled`, {
        status: booking.status,
      });
    }
    const names = await catalog.describeProducts({
      propertyIds: [booking.propertyId],
      roomTypeIds: [],
      ratePlanIds: [],
    });
    const today = todayIn(names.properties.get(booking.propertyId).timezone);
    const penaltyCents = penaltyFor(booking, today);
    const { booking: updated } = await transition(tx, booking, STATUS.cancelPending, {
      data: { penaltyAmount: formatCents(penaltyCents) },
      event: 'cancel_requested',
      actor: `partner:${partnerId}`,
      eventData: { reason: input.reason ?? null, penalty: formatCents(penaltyCents), today },
    });
    const deliveryId = await delivery.enqueueDelivery(tx, {
      targetType: 'provider',
      targetId: booking.providerId,
      event: 'booking.cancelled',
      payload: await bookingCancelledEvent(updated, tx),
      bookingId: booking.id,
    });
    return { booking: updated, deliveryId, changed: true };
  });

  if (outcome.changed) {
    await delivery.dispatch(outcome.deliveryId);
    bookingsTotal.inc({ status: STATUS.cancelPending });
    logger.info({ bookingId, partnerId }, 'cancellation requested');
  }
  return toBookingView(outcome.booking);
}
