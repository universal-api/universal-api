import { fromDbDate, toIso } from '../../shared/dates.js';
import { money, toCents } from '../../shared/money.js';
import * as catalog from '../catalog/index.js';
import * as mapping from '../mapping/index.js';
import * as partners from '../partners/index.js';

/** Booking row with rooms, as loaded by this module. */
export const WITH_ROOMS = { rooms: { orderBy: { position: 'asc' } } };

const moneyOf = (decimal, currency) =>
  decimal === null || decimal === undefined ? null : money(toCents(decimal), currency);

/**
 * Partner view (Booking schema). Names come from one catalog lookup for all bookings.
 * @param {any[]} bookings rows loaded with WITH_ROOMS
 */
export async function toBookingViews(bookings) {
  if (bookings.length === 0) return [];
  const names = await catalog.describeProducts({
    propertyIds: [...new Set(bookings.map((b) => b.propertyId))],
    roomTypeIds: [...new Set(bookings.map((b) => b.roomTypeId))],
    ratePlanIds: [...new Set(bookings.map((b) => b.ratePlanId))],
  });
  return bookings.map((booking) => {
    const property = names.properties.get(booking.propertyId);
    const roomType = names.roomTypes.get(booking.roomTypeId);
    const ratePlan = names.ratePlans.get(booking.ratePlanId);
    return {
      id: booking.id,
      status: booking.status,
      property: { id: booking.propertyId, name: property?.name ?? '' },
      roomType: { id: booking.roomTypeId, name: roomType?.name ?? '' },
      ratePlan: {
        id: booking.ratePlanId,
        name: ratePlan?.name ?? '',
        mealPlan: ratePlan?.mealPlan ?? 'RO',
      },
      checkIn: fromDbDate(booking.checkIn),
      checkOut: fromDbDate(booking.checkOut),
      rooms: booking.rooms.map((room) => ({
        guestName: room.guestName,
        adults: room.adults,
        childAges: room.childAges,
        nightlyPrices: room.nightlyPrices,
      })),
      total: moneyOf(booking.totalAmount, booking.currency),
      cancellationPolicy: booking.cancellationPolicy,
      penalty: moneyOf(booking.penaltyAmount, booking.currency),
      partnerReference: booking.partnerReference,
      hotelReservationCode: booking.hotelReservationCode,
      specialRequests: booking.specialRequests,
      rejectionReason: booking.rejectionReason,
      createdAt: booking.createdAt.toISOString(),
      confirmedAt: toIso(booking.confirmedAt),
      cancelledAt: toIso(booking.cancelledAt),
    };
  });
}

export async function toBookingView(booking) {
  const [view] = await toBookingViews([booking]);
  return view;
}

/**
 * booking.created for the channel manager: codes in its own namespace, partner billing
 * details (D10: the hotel invoices the partner) and no payment data.
 * @param {any} booking row with rooms
 * @param {import('@prisma/client').Prisma.TransactionClient} [db]
 */
export async function bookingCreatedEvent(booking, db) {
  const codes = await mapping.codesForBooking(
    booking.connectionId,
    { roomTypeId: booking.roomTypeId, ratePlanId: booking.ratePlanId },
    db,
  );
  return {
    event: 'booking.created',
    bookingId: booking.id,
    propertyCode: codes.propertyCode,
    checkIn: fromDbDate(booking.checkIn),
    checkOut: fromDbDate(booking.checkOut),
    rooms: booking.rooms.map((room) => ({
      roomTypeCode: codes.roomTypeCode,
      ratePlanCode: codes.ratePlanCode,
      adults: room.adults,
      childAges: room.childAges,
      guestName: room.guestName,
      nightlyPrices: room.nightlyPrices,
    })),
    total: moneyOf(booking.totalAmount, booking.currency),
    specialRequests: booking.specialRequests,
    payment: { type: 'invoice_partner' },
    partner: await partners.getPartnerBilling(booking.partnerId, db),
    partnerReference: booking.partnerReference,
    cancellationPolicy: booking.cancellationPolicy,
    createdAt: booking.createdAt.toISOString(),
  };
}

/**
 * booking.cancelled for the channel manager.
 * @param {any} booking
 * @param {import('@prisma/client').Prisma.TransactionClient} [db]
 */
export async function bookingCancelledEvent(booking, db) {
  const connection = await mapping.getConnection(booking.connectionId, db);
  return {
    event: 'booking.cancelled',
    bookingId: booking.id,
    propertyCode: connection.propertyCode,
    hotelReservationCode: booking.hotelReservationCode,
    checkIn: fromDbDate(booking.checkIn),
    checkOut: fromDbDate(booking.checkOut),
    penalty: moneyOf(booking.penaltyAmount ?? '0', booking.currency),
    partnerReference: booking.partnerReference,
    requestedAt: booking.statusChangedAt.toISOString(),
  };
}

/**
 * Partner webhook body (BookingWebhookEvent).
 * @param {string} event booking.confirmed | booking.rejected | booking.cancelled | booking.cancel_rejected
 * @param {any} booking row after the change
 * @param {{ reason?: string | null }} [extra]
 */
export function partnerEvent(event, booking, extra = {}) {
  return {
    event,
    bookingId: booking.id,
    partnerReference: booking.partnerReference,
    status: booking.status,
    hotelReservationCode: booking.hotelReservationCode,
    reason: extra.reason ?? null,
    penalty:
      event === 'booking.cancelled'
        ? moneyOf(booking.penaltyAmount ?? '0', booking.currency)
        : null,
    occurredAt: booking.statusChangedAt.toISOString(),
  };
}
