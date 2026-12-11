import { prisma } from '../../shared/db.js';
import { newId } from '../../shared/ids.js';
import {
  decodeCursor,
  newestFirstAfter,
  NEWEST_FIRST,
  parseLimit,
  toPage,
  createdAtCursor,
} from '../../shared/pagination.js';
import { now } from '../../shared/clock.js';

/**
 * Append-only audit log of staff writes.
 * @param {import('@prisma/client').Prisma.TransactionClient | typeof prisma} db
 * @param {{ actor: string, action: string, entity: string, entityId?: string | null,
 *   before?: unknown, after?: unknown }} entry
 */
export async function recordAudit(db, entry) {
  await db.auditLog.create({
    data: {
      id: newId('aud'),
      actor: entry.actor,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId ?? null,
      before: entry.before ?? undefined,
      after: entry.after ?? undefined,
      createdAt: now(),
    },
  });
}

/**
 * @param {{ entity?: string, entityId?: string, limit?: unknown, cursor?: unknown }} query
 */
export async function listAuditLogs(query) {
  const limit = parseLimit(query.limit);
  const rows = await prisma.auditLog.findMany({
    where: {
      ...(query.entity ? { entity: query.entity } : {}),
      ...(query.entityId ? { entityId: query.entityId } : {}),
      ...newestFirstAfter(decodeCursor(query.cursor)),
    },
    orderBy: NEWEST_FIRST,
    take: limit + 1,
  });
  const page = toPage(rows, limit, createdAtCursor);
  return {
    data: page.data.map((row) => ({
      id: row.id,
      actor: row.actor,
      action: row.action,
      entity: row.entity,
      entityId: row.entityId,
      before: row.before ?? null,
      after: row.after ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor: page.nextCursor,
  };
}
