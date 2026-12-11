import { prisma, lockProperty, isUniqueViolation } from '../../shared/db.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';
import { fromDbDate, toDbDate, toIso } from '../../shared/dates.js';
import { invalidState, mappingError, notFound, validationError } from '../../shared/errors.js';
import * as catalog from '../catalog/index.js';

export const ENTITY = Object.freeze({ roomType: 'room_type', ratePlan: 'rate_plan' });

/**
 * @typedef {import('@prisma/client').Prisma.TransactionClient} Tx
 */

function syncResult(property, connection) {
  return {
    propertyId: property.id,
    propertyCode: connection.propertyCode,
    propertyStatus: property.status,
    connectionStatus: connection.status,
  };
}

/**
 * The connection of this CM for this hotel code, in any status. Anything else is 404 (D11).
 * @param {string} providerId
 * @param {string} propertyCode
 * @param {Tx | typeof prisma} [db]
 */
export async function resolveConnection(providerId, propertyCode, db = prisma) {
  const connection = await db.connection.findUnique({
    where: { providerId_propertyCode: { providerId, propertyCode } },
  });
  if (!connection) throw notFound(`Unknown property code "${propertyCode}"`);
  return connection;
}

/**
 * Lock the property for the rest of the transaction and return the connection.
 * @param {Tx} tx
 */
async function lockConnection(tx, providerId, propertyCode) {
  const connection = await resolveConnection(providerId, propertyCode, tx);
  await lockProperty(tx, connection.propertyId);
  return connection;
}

/**
 * PUT /provider/properties/{code}. First call creates property (pending), connection (active)
 * and mapping. A disconnected connection is reactivated unless another CM holds the property (D12).
 * @param {string} providerId
 * @param {string} propertyCode
 * @param {import('../catalog/properties.js').PropertyDetailsInput} input
 */
export async function upsertProperty(providerId, propertyCode, input) {
  catalog.assertValidPropertyDetails(input);
  try {
    return await upsertPropertyOnce(providerId, propertyCode, input);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // Either a concurrent first PUT created the connection (retry finds it), or another CM
    // activated a connection for the same property in the meantime (retry refuses with 409).
    try {
      return await upsertPropertyOnce(providerId, propertyCode, input);
    } catch (retryErr) {
      if (isUniqueViolation(retryErr)) {
        throw invalidState('Another channel manager has an active connection for this property');
      }
      throw retryErr;
    }
  }
}

async function upsertPropertyOnce(providerId, propertyCode, input) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.connection.findUnique({
      where: { providerId_propertyCode: { providerId, propertyCode } },
    });

    if (!existing) {
      const property = await catalog.createProperty(tx, input);
      const connection = await tx.connection.create({
        data: {
          id: newId('conn'),
          propertyId: property.id,
          providerId,
          propertyCode,
          status: 'active',
          connectedAt: now(),
        },
      });
      return syncResult(property, connection);
    }

    await lockProperty(tx, existing.propertyId);
    const property = await catalog.updatePropertyDetails(tx, existing.propertyId, input);
    let connection = existing;
    if (existing.status !== 'active') {
      const other = await tx.connection.findFirst({
        where: { propertyId: existing.propertyId, status: 'active', id: { not: existing.id } },
      });
      if (other) {
        throw invalidState('Another channel manager has an active connection for this property');
      }
      connection = await tx.connection.update({
        where: { id: existing.id },
        data: { status: 'active', connectedAt: now(), disconnectedAt: null },
      });
    }
    return syncResult(property, connection);
  });
}

/**
 * DELETE /provider/properties/{code}: the hotel leaves this channel. Data is kept.
 */
export async function disconnectProperty(providerId, propertyCode) {
  return prisma.$transaction(async (tx) => {
    const connection = await lockConnection(tx, providerId, propertyCode);
    const updated =
      connection.status === 'active'
        ? await tx.connection.update({
            where: { id: connection.id },
            data: { status: 'disconnected', disconnectedAt: now() },
          })
        : connection;
    const propertyStatus = await catalog.getPropertyStatusById(connection.propertyId, tx);
    return syncResult({ id: connection.propertyId, status: propertyStatus }, updated);
  });
}

export async function getPropertySyncStatus(providerId, propertyCode) {
  const connection = await resolveConnection(providerId, propertyCode);
  const propertyStatus = await catalog.getPropertyStatusById(connection.propertyId);
  return {
    propertyId: connection.propertyId,
    propertyStatus,
    connectionStatus: connection.status,
    horizonDate: fromDbDate(connection.horizonDate),
    lastMessageAt: toIso(connection.lastMessageAt),
  };
}

function assertUniqueCodes(items, codeField, path) {
  const seen = new Set();
  const duplicates = new Set();
  for (const item of items) {
    if (seen.has(item[codeField])) duplicates.add(item[codeField]);
    seen.add(item[codeField]);
  }
  if (duplicates.size > 0) {
    throw validationError(`Duplicate ${codeField} in the list`, {
      fields: [...duplicates].map((code) => ({ path, message: `duplicate code ${code}` })),
    });
  }
}

/** @param {Tx} tx */
async function refsByCode(tx, connectionId, entityType) {
  const refs = await tx.externalRef.findMany({ where: { connectionId, entityType } });
  return new Map(refs.map((ref) => [ref.code, ref]));
}

/** @param {Tx} tx */
async function createRef(tx, connectionId, entityType, code, internalId) {
  return tx.externalRef.create({
    data: { id: newId('ref'), connectionId, entityType, code, internalId },
  });
}

/**
 * PUT room-types: full list. New codes are created, known ones updated and reactivated,
 * missing ones deactivated (never deleted).
 * @param {string} providerId
 * @param {string} propertyCode
 * @param {Array<{ roomTypeCode: string, name: string, maxAdults: number, maxChildren: number,
 *   maxOccupancy: number }>} roomTypes
 */
export async function replaceRoomTypes(providerId, propertyCode, roomTypes) {
  assertUniqueCodes(roomTypes, 'roomTypeCode', 'body.roomTypes');
  const invalid = roomTypes.filter((item) => item.maxAdults > item.maxOccupancy);
  if (invalid.length > 0) {
    throw validationError('maxAdults cannot exceed maxOccupancy', {
      fields: invalid.map((item) => ({
        path: 'body.roomTypes',
        message: `${item.roomTypeCode}: maxAdults > maxOccupancy`,
      })),
    });
  }

  return prisma.$transaction(async (tx) => {
    const connection = await lockConnection(tx, providerId, propertyCode);
    const refs = await refsByCode(tx, connection.id, ENTITY.roomType);
    const listed = new Set();

    for (const item of roomTypes) {
      const fields = {
        name: item.name,
        maxAdults: item.maxAdults,
        maxChildren: item.maxChildren,
        maxOccupancy: item.maxOccupancy,
      };
      const ref = refs.get(item.roomTypeCode);
      if (ref) {
        await catalog.updateRoomType(tx, ref.internalId, fields);
        listed.add(ref.internalId);
      } else {
        const created = await catalog.createRoomType(tx, connection.propertyId, fields);
        const newRef = await createRef(
          tx,
          connection.id,
          ENTITY.roomType,
          item.roomTypeCode,
          created.id,
        );
        refs.set(item.roomTypeCode, newRef);
        listed.add(created.id);
      }
    }

    const missing = [...refs.values()].map((ref) => ref.internalId).filter((id) => !listed.has(id));
    await catalog.deactivateRoomTypes(tx, missing);
    await catalog.touchProperty(tx, connection.propertyId);

    const rows = await catalog.listRoomTypes(
      [...refs.values()].map((ref) => ref.internalId),
      tx,
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return {
      propertyId: connection.propertyId,
      roomTypes: [...refs.values()]
        .sort((a, b) => a.code.localeCompare(b.code))
        .map((ref) => {
          const row = byId.get(ref.internalId);
          return {
            roomTypeCode: ref.code,
            roomTypeId: row.id,
            name: row.name,
            maxAdults: row.maxAdults,
            maxChildren: row.maxChildren,
            maxOccupancy: row.maxOccupancy,
            status: row.status,
          };
        }),
    };
  });
}

/**
 * PUT rate-plans: full list, same semantics. roomTypeCodes must be known codes of this
 * connection, else 422 mapping_error.
 * @param {string} providerId
 * @param {string} propertyCode
 * @param {Array<{ ratePlanCode: string, name: string, mealPlan: string, currency: string,
 *   roomTypeCodes: string[], cancellationPolicy: object }>} ratePlans
 */
export async function replaceRatePlans(providerId, propertyCode, ratePlans) {
  assertUniqueCodes(ratePlans, 'ratePlanCode', 'body.ratePlans');

  return prisma.$transaction(async (tx) => {
    const connection = await lockConnection(tx, providerId, propertyCode);
    const roomTypeRefs = await refsByCode(tx, connection.id, ENTITY.roomType);
    const unknown = [
      ...new Set(
        ratePlans.flatMap((plan) => plan.roomTypeCodes).filter((code) => !roomTypeRefs.has(code)),
      ),
    ];
    if (unknown.length > 0) {
      throw mappingError('Unknown room type codes in roomTypeCodes', {
        unknownRoomTypeCodes: unknown.sort(),
      });
    }

    const refs = await refsByCode(tx, connection.id, ENTITY.ratePlan);
    const listed = new Set();

    for (const plan of ratePlans) {
      const fields = {
        name: plan.name,
        mealPlan: plan.mealPlan,
        currency: plan.currency,
        cancellationPolicy: plan.cancellationPolicy,
      };
      const ref = refs.get(plan.ratePlanCode);
      let ratePlanId;
      if (ref) {
        await catalog.updateRatePlan(tx, ref.internalId, fields);
        ratePlanId = ref.internalId;
      } else {
        const created = await catalog.createRatePlan(tx, connection.propertyId, fields);
        refs.set(
          plan.ratePlanCode,
          await createRef(tx, connection.id, ENTITY.ratePlan, plan.ratePlanCode, created.id),
        );
        ratePlanId = created.id;
      }
      listed.add(ratePlanId);
      await catalog.setRatePlanRoomTypes(
        tx,
        ratePlanId,
        plan.roomTypeCodes.map((code) => roomTypeRefs.get(code).internalId),
      );
    }

    const missing = [...refs.values()].map((ref) => ref.internalId).filter((id) => !listed.has(id));
    await catalog.deactivateRatePlans(tx, missing);
    await catalog.touchProperty(tx, connection.propertyId);

    const codeOfRoomType = new Map(
      [...roomTypeRefs.values()].map((ref) => [ref.internalId, ref.code]),
    );
    const rows = await catalog.listRatePlans(
      [...refs.values()].map((ref) => ref.internalId),
      tx,
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return {
      propertyId: connection.propertyId,
      ratePlans: [...refs.values()]
        .sort((a, b) => a.code.localeCompare(b.code))
        .map((ref) => {
          const row = byId.get(ref.internalId);
          return {
            ratePlanCode: ref.code,
            ratePlanId: row.id,
            name: row.name,
            mealPlan: row.mealPlan,
            currency: row.currency,
            roomTypeCodes: row.roomTypes
              .map((link) => codeOfRoomType.get(link.roomTypeId))
              .filter(Boolean)
              .sort(),
            cancellationPolicy: row.cancellationPolicy,
            status: row.status,
          };
        }),
    };
  });
}

/**
 * Map CM codes to internal ids for one connection.
 * @param {string} connectionId
 * @param {{ roomTypeCodes: string[], ratePlanCodes: string[] }} codes
 * @param {Tx | typeof prisma} [db]
 */
export async function mapCodes(connectionId, codes, db = prisma) {
  const refs = await db.externalRef.findMany({
    where: {
      connectionId,
      OR: [
        { entityType: ENTITY.roomType, code: { in: codes.roomTypeCodes } },
        { entityType: ENTITY.ratePlan, code: { in: codes.ratePlanCodes } },
      ],
    },
  });
  const roomTypes = new Map();
  const ratePlans = new Map();
  for (const ref of refs) {
    (ref.entityType === ENTITY.roomType ? roomTypes : ratePlans).set(ref.code, ref.internalId);
  }
  return {
    roomTypes,
    ratePlans,
    unknownRoomTypeCodes: codes.roomTypeCodes.filter((code) => !roomTypes.has(code)).sort(),
    unknownRatePlanCodes: codes.ratePlanCodes.filter((code) => !ratePlans.has(code)).sort(),
  };
}

/** The CM's codes for a booking's property, room type and rate plan. */
export async function codesForBooking(connectionId, { roomTypeId, ratePlanId }, db = prisma) {
  const connection = await db.connection.findUnique({ where: { id: connectionId } });
  if (!connection) throw notFound('Connection not found');
  const refs = await db.externalRef.findMany({
    where: { connectionId, internalId: { in: [roomTypeId, ratePlanId] } },
  });
  const code = (entityType, id) =>
    refs.find((ref) => ref.entityType === entityType && ref.internalId === id)?.code ?? null;
  return {
    propertyCode: connection.propertyCode,
    roomTypeCode: code(ENTITY.roomType, roomTypeId),
    ratePlanCode: code(ENTITY.ratePlan, ratePlanId),
  };
}

/** The active connection (route) of a property, or null (D12: at most one). */
export async function findActiveConnection(propertyId, db = prisma) {
  return db.connection.findFirst({ where: { propertyId, status: 'active' } });
}

export async function getConnection(connectionId, db = prisma) {
  const connection = await db.connection.findUnique({ where: { id: connectionId } });
  if (!connection) throw notFound('Connection not found');
  return connection;
}

/** Ids of every connection of a CM; booking queries filter by these. */
export async function listConnectionIdsOfProvider(providerId) {
  const rows = await prisma.connection.findMany({ where: { providerId }, select: { id: true } });
  return rows.map((row) => row.id);
}

/**
 * Record a processed ARI message on the connection.
 * @param {Tx} tx
 * @param {string} connectionId
 * @param {{ lastMessageAt: Date, horizonDate: string | null }} sync
 */
export async function recordConnectionSync(tx, connectionId, { lastMessageAt, horizonDate }) {
  await tx.connection.update({
    where: { id: connectionId },
    data: {
      lastMessageAt,
      horizonDate: horizonDate ? toDbDate(horizonDate) : null,
    },
  });
}

/** Latest connection per property, for staff views. */
export async function connectionsByProperty(propertyIds) {
  const rows = await prisma.connection.findMany({
    where: { propertyId: { in: propertyIds } },
    orderBy: { connectedAt: 'asc' },
  });
  const result = new Map();
  for (const row of rows) {
    // An active connection wins over any disconnected one.
    if (!result.has(row.propertyId) || row.status === 'active') result.set(row.propertyId, row);
  }
  return result;
}

/** Connection with its code mapping, for staff. */
export async function getConnectionDetails(connectionId) {
  const connection = await prisma.connection.findUnique({
    where: { id: connectionId },
    include: { externalRefs: { orderBy: [{ entityType: 'asc' }, { code: 'asc' }] } },
  });
  if (!connection) throw notFound('Connection not found');
  return {
    id: connection.id,
    propertyId: connection.propertyId,
    providerId: connection.providerId,
    propertyCode: connection.propertyCode,
    status: connection.status,
    horizonDate: fromDbDate(connection.horizonDate),
    lastMessageAt: toIso(connection.lastMessageAt),
    connectedAt: connection.connectedAt.toISOString(),
    disconnectedAt: toIso(connection.disconnectedAt),
    mappings: connection.externalRefs.map((ref) => ({
      entityType: ref.entityType,
      code: ref.code,
      internalId: ref.internalId,
    })),
  };
}
