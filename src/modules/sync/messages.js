import { prisma, isUniqueViolation } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';
import { daysBetween, toIso } from '../../shared/dates.js';
import { invalidState, notFound, validationError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { decodeCursor, newestFirstAfter, parseLimit, toPage } from '../../shared/pagination.js';
import { recordAudit } from '../audit/index.js';
import * as mapping from '../mapping/index.js';
import { enqueueMessage } from './queue.js';

/** sentAt may run slightly ahead of our clock, but not enough to lock rows in the future. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const MAX_FIELD_ERRORS = 20;

/** Provider view of a message. */
function toProviderView(row, propertyCode) {
  return {
    id: row.id,
    messageId: row.messageId,
    propertyCode,
    status: row.status,
    appliedCount: row.appliedCount,
    skippedCount: row.skippedCount,
    error: row.error ?? null,
    sentAt: row.sentAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    processedAt: toIso(row.processedAt),
  };
}

function toAdminView(row) {
  return {
    id: row.id,
    providerId: row.providerId,
    connectionId: row.connectionId,
    messageId: row.messageId,
    type: row.type,
    status: row.status,
    appliedCount: row.appliedCount,
    skippedCount: row.skippedCount,
    error: row.error ?? null,
    sentAt: row.sentAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    processedAt: toIso(row.processedAt),
  };
}

/**
 * Checks the OpenAPI schema cannot express: item count, range order and length, sentAt.
 * @param {{ sentAt: string, availability?: any[], rates?: any[], restrictions?: any[] }} body
 */
export function assertAriMessageValid(body) {
  const lists = {
    availability: body.availability ?? [],
    rates: body.rates ?? [],
    restrictions: body.restrictions ?? [],
  };
  const items = Object.values(lists).reduce((total, list) => total + list.length, 0);
  if (items > config.ari.maxItemsPerMessage) {
    throw validationError(`At most ${config.ari.maxItemsPerMessage} items per message`, {
      fields: [{ path: 'body', message: `${items} items` }],
    });
  }

  const fields = [];
  for (const [name, list] of Object.entries(lists)) {
    list.forEach((item, index) => {
      const days = daysBetween(item.dateFrom, item.dateTo);
      if (days < 0) {
        fields.push({ path: `body.${name}.${index}`, message: 'dateTo is before dateFrom' });
      } else if (days + 1 > config.ari.maxRangeDays) {
        fields.push({
          path: `body.${name}.${index}`,
          message: `range longer than ${config.ari.maxRangeDays} days`,
        });
      }
    });
  }
  if (Date.parse(body.sentAt) > now().getTime() + MAX_CLOCK_SKEW_MS) {
    fields.push({ path: 'body.sentAt', message: 'is in the future' });
  }
  if (fields.length > 0) {
    throw validationError('Invalid ARI message', { fields: fields.slice(0, MAX_FIELD_ERRORS) });
  }
}

/**
 * Record an ARI message and queue it. A repeated messageId of this CM returns the stored
 * message instead (duplicate: true). PostgreSQL is the source of truth: if queueing fails,
 * the sweeper picks the message up.
 * @param {string} providerId
 * @param {string} propertyCode
 * @param {object} body
 * @returns {Promise<{ duplicate: boolean, message: object }>}
 */
export async function receiveAriMessage(providerId, propertyCode, body) {
  const connection = await mapping.resolveConnection(providerId, propertyCode);
  assertAriMessageValid(body);

  let row;
  try {
    row = await prisma.inboundMessage.create({
      data: {
        id: newId('msg'),
        providerId,
        connectionId: connection.id,
        messageId: body.messageId,
        type: 'ari',
        status: 'received',
        payload: {
          availability: body.availability ?? [],
          rates: body.rates ?? [],
          restrictions: body.restrictions ?? [],
        },
        sentAt: new Date(body.sentAt),
        receivedAt: now(),
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const existing = await prisma.inboundMessage.findUnique({
      where: { providerId_messageId: { providerId, messageId: body.messageId } },
    });
    const existingConnection = await mapping.getConnection(existing.connectionId);
    return {
      duplicate: true,
      message: toProviderView(existing, existingConnection.propertyCode),
    };
  }

  try {
    await enqueueMessage(row.id);
  } catch (err) {
    logger.warn({ err, inboundMessageId: row.id }, 'could not queue ARI message; the sweeper will');
  }
  return {
    duplicate: false,
    message: { id: row.id, messageId: row.messageId, status: row.status },
  };
}

/** GET /provider/messages/{id}: only this CM's messages; anything else is 404. */
export async function getMessageForProvider(providerId, id) {
  const row = await prisma.inboundMessage.findFirst({ where: { id, providerId } });
  if (!row) throw notFound('Message not found');
  const connection = await mapping.getConnection(row.connectionId);
  return toProviderView(row, connection.propertyCode);
}

/** @param {{ status?: string, connectionId?: string, limit?: unknown, cursor?: unknown }} query */
export async function listMessages(query) {
  const limit = parseLimit(query.limit);
  const where = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.connectionId ? { connectionId: query.connectionId } : {}),
    ...newestFirstAfter(decodeCursor(query.cursor), 'receivedAt'),
  };
  const rows = await prisma.inboundMessage.findMany({
    where,
    orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
  });
  const page = toPage(rows, limit, (row) => ({ c: row.receivedAt.toISOString(), i: row.id }));
  return { data: page.data.map(toAdminView), nextCursor: page.nextCursor };
}

/** Message counts by status for one connection. */
export async function countMessagesByStatus(connectionId) {
  const groups = await prisma.inboundMessage.groupBy({
    by: ['status'],
    where: { connectionId },
    _count: { _all: true },
  });
  const counts = { received: 0, processing: 0, processed: 0, failed: 0 };
  for (const group of groups) counts[group.status] = group._count._all;
  return counts;
}

/** Re-run a failed message from the start; audited. */
export async function retryMessage(id, { actor }) {
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.inboundMessage.findUnique({ where: { id } });
    if (!before) throw notFound('Message not found');
    if (before.status !== 'failed') {
      throw invalidState(`Only failed messages can be retried (status is ${before.status})`);
    }
    const after = await tx.inboundMessage.update({
      where: { id },
      data: { status: 'received', error: null, attempts: 0, processedAt: null },
    });
    await recordAudit(tx, {
      actor,
      action: 'message.retry',
      entity: 'inbound_message',
      entityId: id,
      before: { status: before.status, error: before.error },
      after: { status: after.status },
    });
    return after;
  });
  await enqueueMessage(row.id);
  return toAdminView(row);
}

/** Failed messages, for /admin/alerts. */
export async function failedMessageAlerts() {
  const rows = await prisma.inboundMessage.findMany({
    where: { status: 'failed' },
    orderBy: { receivedAt: 'desc' },
    take: 200,
  });
  return rows.map((row) => ({
    type: 'message_failed',
    severity: 'warning',
    message: `ARI message ${row.messageId} failed: ${row.error?.message ?? 'unknown error'}`,
    entity: 'inbound_message',
    entityId: row.id,
    since: toIso(row.processedAt ?? row.receivedAt),
    details: {
      connectionId: row.connectionId,
      providerId: row.providerId,
      error: row.error ?? null,
    },
  }));
}
