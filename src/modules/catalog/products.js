import { prisma } from '../../shared/db.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';

/**
 * @typedef {object} RoomTypeFields
 * @property {string} name
 * @property {number} maxAdults
 * @property {number} maxChildren
 * @property {number} maxOccupancy
 */

/**
 * @typedef {object} RatePlanFields
 * @property {string} name
 * @property {string} mealPlan
 * @property {string} currency
 * @property {{ freeUntilDaysBefore: number | null, penalty: { type: string, value: number } }} cancellationPolicy
 */

/**
 * @param {import('@prisma/client').Prisma.TransactionClient} db
 * @param {string} propertyId
 * @param {RoomTypeFields} fields
 */
export async function createRoomType(db, propertyId, fields) {
  const at = now();
  return db.roomType.create({
    data: {
      id: newId('rt'),
      propertyId,
      ...fields,
      status: 'active',
      createdAt: at,
      updatedAt: at,
    },
  });
}

/** Update fields and (re)activate: a code present in the list is active. */
export async function updateRoomType(db, roomTypeId, fields) {
  return db.roomType.update({
    where: { id: roomTypeId },
    data: { ...fields, status: 'active', updatedAt: now() },
  });
}

/** Codes missing from a full list become inactive; they are never deleted. */
export async function deactivateRoomTypes(db, roomTypeIds) {
  if (roomTypeIds.length === 0) return;
  await db.roomType.updateMany({
    where: { id: { in: roomTypeIds }, status: 'active' },
    data: { status: 'inactive', updatedAt: now() },
  });
}

export async function createRatePlan(db, propertyId, fields) {
  const at = now();
  return db.ratePlan.create({
    data: {
      id: newId('rp'),
      propertyId,
      ...fields,
      status: 'active',
      createdAt: at,
      updatedAt: at,
    },
  });
}

export async function updateRatePlan(db, ratePlanId, fields) {
  return db.ratePlan.update({
    where: { id: ratePlanId },
    data: { ...fields, status: 'active', updatedAt: now() },
  });
}

export async function deactivateRatePlans(db, ratePlanIds) {
  if (ratePlanIds.length === 0) return;
  await db.ratePlan.updateMany({
    where: { id: { in: ratePlanIds }, status: 'active' },
    data: { status: 'inactive', updatedAt: now() },
  });
}

/** Replace the room types a rate plan is sold with. */
export async function setRatePlanRoomTypes(db, ratePlanId, roomTypeIds) {
  await db.ratePlanRoomType.deleteMany({ where: { ratePlanId } });
  if (roomTypeIds.length > 0) {
    await db.ratePlanRoomType.createMany({
      data: roomTypeIds.map((roomTypeId) => ({ ratePlanId, roomTypeId })),
    });
  }
}

export async function listRoomTypes(ids, db = prisma) {
  return db.roomType.findMany({ where: { id: { in: ids } } });
}

export async function listRatePlans(ids, db = prisma) {
  return db.ratePlan.findMany({ where: { id: { in: ids } }, include: { roomTypes: true } });
}

/** Active room type ids of a property; the horizon is computed over these. */
export async function listActiveRoomTypeIds(propertyId, db = prisma) {
  const rows = await db.roomType.findMany({
    where: { propertyId, status: 'active' },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/**
 * Active room types with their capacity for many hotels, in one query. Search uses it to
 * start reading ARI while the full catalog read runs; visibility is applied afterwards.
 * @param {string[]} propertyIds
 */
export async function listActiveRoomTypeCapacities(propertyIds) {
  return prisma.roomType.findMany({
    where: { propertyId: { in: propertyIds }, status: 'active' },
    select: { id: true, maxAdults: true, maxChildren: true, maxOccupancy: true },
  });
}
