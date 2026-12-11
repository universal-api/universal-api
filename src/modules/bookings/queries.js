import { prisma } from '../../shared/db.js';
import { now } from '../../shared/clock.js';
import { notFound, validationError } from '../../shared/errors.js';
import { logAlert } from '../../shared/logger.js';
import {
  decodeCursor,
  encodeCursor,
  newestFirstAfter,
  parseLimit,
  toPage,
} from '../../shared/pagination.js';
import * as mapping from '../mapping/index.js';
import { AWAITING_ACK, STATUS } from './booking.states.js';
import {
  WITH_ROOMS,
  bookingCancelledEvent,
  bookingCreatedEvent,
  toBookingView,
  toBookingViews,
} from './views.js';

const createdCursor = (row) => ({ c: row.createdAt.toISOString(), i: row.id });

/** GET /bookings/{id}: only the partner's own bookings. */
export async function getBookingForPartner(partnerId, id) {
  const booking = await prisma.booking.findFirst({ where: { id, partnerId }, include: WITH_ROOMS });
  if (!booking) throw notFound('Booking not found');
  return toBookingView(booking);
}

/** GET /bookings: the partner's bookings, newest first. */
export async function listBookingsForPartner(partnerId, query) {
  const limit = parseLimit(query.limit);
  const created = {
    ...(query.createdFrom ? { gte: new Date(query.createdFrom) } : {}),
    ...(query.createdTo ? { lt: new Date(query.createdTo) } : {}),
  };
  const rows = await prisma.booking.findMany({
    where: {
      partnerId,
      ...(query.status ? { status: query.status } : {}),
      ...(Object.keys(created).length ? { createdAt: created } : {}),
      ...newestFirstAfter(decodeCursor(query.cursor)),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: WITH_ROOMS,
    take: limit + 1,
  });
  const page = toPage(rows, limit, createdCursor);
  return { data: await toBookingViews(page.data), nextCursor: page.nextCursor };
}

/**
 * GET /provider/bookings?status=pending_ack: what this CM still has to acknowledge, oldest
 * first, each with the same body as its webhook.
 */
export async function listPendingForProvider(providerId, query) {
  const limit = parseLimit(query.limit);
  const cursor = decodeCursor(query.cursor);
  if (cursor && (typeof cursor.c !== 'string' || typeof cursor.i !== 'string')) {
    throw validationError('Invalid cursor', { fields: [{ path: 'cursor', message: 'invalid' }] });
  }
  const after = cursor
    ? {
        OR: [
          { statusChangedAt: { gt: new Date(cursor.c) } },
          { statusChangedAt: new Date(cursor.c), id: { gt: cursor.i } },
        ],
      }
    : {};
  const rows = await prisma.booking.findMany({
    where: { providerId, status: { in: AWAITING_ACK }, ...after },
    orderBy: [{ statusChangedAt: 'asc' }, { id: 'asc' }],
    include: WITH_ROOMS,
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const data = [];
  for (const booking of page) {
    data.push(
      booking.status === STATUS.pending
        ? await bookingCreatedEvent(booking)
        : await bookingCancelledEvent(booking),
    );
  }
  const last = page[page.length - 1];
  return {
    data,
    nextCursor: hasMore
      ? encodeCursor({ c: last.statusChangedAt.toISOString(), i: last.id })
      : null,
  };
}

const ackDueAt = (booking, timeouts) =>
  AWAITING_ACK.includes(booking.status)
    ? new Date(booking.statusChangedAt.getTime() + (timeouts.get(booking.providerId) ?? 0) * 60_000)
    : null;

/** GET /admin/bookings: every partner's bookings, newest first. */
export async function listBookingsForAdmin(query) {
  const limit = parseLimit(query.limit);
  const rows = await prisma.booking.findMany({
    where: {
      ...(query.status ? { status: query.status } : {}),
      ...newestFirstAfter(decodeCursor(query.cursor)),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: WITH_ROOMS,
    take: limit + 1,
  });
  const page = toPage(rows, limit, createdCursor);
  const [views, timeouts] = await Promise.all([
    toBookingViews(page.data),
    mapping.listProviderAckTimeouts(),
  ]);
  return {
    data: page.data.map((row, i) => ({
      booking: views[i],
      partnerId: row.partnerId,
      providerId: row.providerId,
      connectionId: row.connectionId,
      ackDueAt: ackDueAt(row, timeouts)?.toISOString() ?? null,
    })),
    nextCursor: page.nextCursor,
  };
}

/** Bookings waiting for an ack longer than their provider's ack timeout. */
export async function ackTimeoutAlerts(at = now()) {
  const timeouts = await mapping.listProviderAckTimeouts();
  const alerts = [];
  for (const [providerId, minutes] of timeouts) {
    const rows = await prisma.booking.findMany({
      where: {
        providerId,
        status: { in: AWAITING_ACK },
        statusChangedAt: { lt: new Date(at.getTime() - minutes * 60_000) },
      },
      orderBy: { statusChangedAt: 'asc' },
      take: 200,
    });
    for (const row of rows) {
      const due = ackDueAt(row, timeouts);
      alerts.push({
        type: 'booking_ack_timeout',
        severity: 'critical',
        message: `${row.status === STATUS.pending ? 'Booking' : 'Cancellation'} ${row.id} not acknowledged by the channel manager`,
        entity: 'booking',
        entityId: row.id,
        since: due.toISOString(),
        details: {
          status: row.status,
          providerId,
          partnerId: row.partnerId,
          ackTimeoutMinutes: minutes,
          waitingSince: row.statusChangedAt.toISOString(),
        },
      });
    }
  }
  return alerts;
}

/** Every 5 minutes: log overdue acks so log-based alerting picks them up. */
export async function checkAckTimeouts() {
  const alerts = await ackTimeoutAlerts();
  for (const alert of alerts)
    logAlert(alert.type, { bookingId: alert.entityId, ...alert.details }, alert.message);
  return alerts.length;
}
