import { prisma } from '../../shared/db.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';
import { notFound, validationError } from '../../shared/errors.js';
import { isValidTimeZone } from '../../shared/dates.js';
import { decodeCursor, encodeCursor, parseLimit } from '../../shared/pagination.js';
import { recordAudit } from '../audit/index.js';

/**
 * The one visibility rule (section 6): an active property with an active connection.
 * This is the only place catalog reads the connections table (owned by mapping), as a
 * read-only relation filter, so that listing and pagination stay a single query.
 */
export function visiblePropertyWhere() {
  return { status: 'active', connections: { some: { status: 'active' } } };
}

/**
 * @typedef {object} PropertyDetailsInput
 * @property {string} name
 * @property {string} countryCode
 * @property {string} city
 * @property {string | null} [address]
 * @property {number | null} [latitude]
 * @property {number | null} [longitude]
 * @property {number | null} [starRating]
 * @property {string} currency
 * @property {string} timezone
 * @property {string | null} [description]
 */

/** @param {PropertyDetailsInput} input */
export function assertValidPropertyDetails(input) {
  if (!isValidTimeZone(input.timezone)) {
    throw validationError('timezone is not a valid IANA time zone', {
      fields: [{ path: 'body.timezone', message: 'unknown time zone' }],
    });
  }
}

/** @param {PropertyDetailsInput} input */
function detailsData(input) {
  return {
    name: input.name,
    countryCode: input.countryCode,
    city: input.city,
    address: input.address ?? null,
    latitude: input.latitude ?? null,
    longitude: input.longitude ?? null,
    starRating: input.starRating ?? null,
    currency: input.currency,
    timezone: input.timezone,
    description: input.description ?? null,
  };
}

/**
 * A new property starts pending until staff activate it.
 * @param {import('@prisma/client').Prisma.TransactionClient} db
 * @param {PropertyDetailsInput} input
 */
export async function createProperty(db, input) {
  assertValidPropertyDetails(input);
  const at = now();
  return db.property.create({
    data: {
      id: newId('prop'),
      ...detailsData(input),
      status: 'pending',
      createdAt: at,
      updatedAt: at,
    },
  });
}

/**
 * @param {import('@prisma/client').Prisma.TransactionClient} db
 * @param {string} propertyId
 * @param {PropertyDetailsInput} input
 */
export async function updatePropertyDetails(db, propertyId, input) {
  assertValidPropertyDetails(input);
  return db.property.update({
    where: { id: propertyId },
    data: { ...detailsData(input), updatedAt: now() },
  });
}

/** Bump updated_at so partners using updatedSince see room type and rate plan changes. */
export async function touchProperty(db, propertyId) {
  await db.property.update({ where: { id: propertyId }, data: { updatedAt: now() } });
}

export async function getPropertyStatusById(propertyId, db = prisma) {
  const row = await db.property.findUnique({
    where: { id: propertyId },
    select: { status: true },
  });
  return row?.status ?? null;
}

/** @param {any} row */
function contentOf(row) {
  const content = row.content && typeof row.content === 'object' ? row.content : {};
  return {
    description: content.description ?? null,
    photos: Array.isArray(content.photos) ? content.photos : [],
    amenities: Array.isArray(content.amenities) ? content.amenities : [],
  };
}

/** Staff view; the connection is added by the caller. */
export function toAdminPropertyView(row) {
  return {
    id: row.id,
    name: row.name,
    countryCode: row.countryCode,
    city: row.city,
    currency: row.currency,
    timezone: row.timezone,
    status: row.status,
    content: contentOf(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * @param {{ status?: string, limit?: unknown, cursor?: unknown }} query
 */
export async function listPropertiesForAdmin(query) {
  const limit = parseLimit(query.limit);
  const cursor = decodeCursor(query.cursor);
  const rows = await prisma.property.findMany({
    where: {
      ...(query.status ? { status: query.status } : {}),
      ...(cursor ? { id: { gt: String(cursor.i) } } : {}),
    },
    orderBy: { id: 'asc' },
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return {
    data: data.map(toAdminPropertyView),
    nextCursor: hasMore ? encodeCursor({ i: data[data.length - 1].id }) : null,
  };
}

export async function getPropertyForAdmin(propertyId) {
  const row = await prisma.property.findUnique({ where: { id: propertyId } });
  if (!row) throw notFound('Property not found');
  return toAdminPropertyView(row);
}

/**
 * Activate or suspend; audited.
 * @param {string} propertyId
 * @param {'active' | 'suspended'} status
 * @param {{ actor: string }} context
 */
export async function setPropertyStatus(propertyId, status, { actor }) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.property.findUnique({ where: { id: propertyId } });
    if (!before) throw notFound('Property not found');
    const after = await tx.property.update({
      where: { id: propertyId },
      data: { status, updatedAt: now() },
    });
    await recordAudit(tx, {
      actor,
      action: status === 'active' ? 'property.activate' : 'property.suspend',
      entity: 'property',
      entityId: propertyId,
      before: { status: before.status },
      after: { status: after.status },
    });
    return toAdminPropertyView(after);
  });
}

/**
 * Staff-maintained content the CM cannot send. Sent fields replace, omitted fields stay.
 * @param {string} propertyId
 * @param {{ description?: string | null, photos?: string[], amenities?: string[] }} patch
 * @param {{ actor: string }} context
 */
export async function updatePropertyContent(propertyId, patch, { actor }) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.property.findUnique({ where: { id: propertyId } });
    if (!before) throw notFound('Property not found');
    const content = { ...contentOf(before) };
    for (const key of ['description', 'photos', 'amenities']) {
      if (patch[key] !== undefined) content[key] = patch[key];
    }
    const after = await tx.property.update({
      where: { id: propertyId },
      data: { content, updatedAt: now() },
    });
    await recordAudit(tx, {
      actor,
      action: 'property.content.update',
      entity: 'property',
      entityId: propertyId,
      before: contentOf(before),
      after: content,
    });
    return toAdminPropertyView(after);
  });
}

/** Partner view of a property. */
export function toPartnerSummary(row) {
  return {
    id: row.id,
    name: row.name,
    countryCode: row.countryCode,
    city: row.city,
    address: row.address,
    latitude: row.latitude,
    longitude: row.longitude,
    starRating: row.starRating,
    currency: row.currency,
    timezone: row.timezone,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * @param {{ countryCode?: string, city?: string, updatedSince?: string,
 *   limit?: unknown, cursor?: unknown }} query
 */
export async function listVisibleProperties(query) {
  const limit = parseLimit(query.limit);
  const cursor = decodeCursor(query.cursor);
  const rows = await prisma.property.findMany({
    where: {
      ...visiblePropertyWhere(),
      ...(query.countryCode ? { countryCode: query.countryCode } : {}),
      ...(query.city ? { city: { equals: query.city, mode: 'insensitive' } } : {}),
      ...(query.updatedSince ? { updatedAt: { gte: new Date(query.updatedSince) } } : {}),
      ...(cursor ? { id: { gt: String(cursor.i) } } : {}),
    },
    orderBy: { id: 'asc' },
    take: limit + 1,
  });
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return {
    data: data.map(toPartnerSummary),
    nextCursor: hasMore ? encodeCursor({ i: data[data.length - 1].id }) : null,
  };
}

/** Details with active room types and active rate plans; 404 when not visible. */
export async function getVisibleProperty(propertyId) {
  const row = await prisma.property.findFirst({
    where: { id: propertyId, ...visiblePropertyWhere() },
    include: {
      roomTypes: { where: { status: 'active' }, orderBy: { name: 'asc' } },
      ratePlans: {
        where: { status: 'active' },
        orderBy: { name: 'asc' },
        include: { roomTypes: { where: { roomType: { status: 'active' } } } },
      },
    },
  });
  if (!row) throw notFound('Property not found');
  const content = contentOf(row);
  return {
    ...toPartnerSummary(row),
    description: content.description ?? row.description,
    photos: content.photos,
    amenities: content.amenities,
    roomTypes: row.roomTypes.map((roomType) => ({
      id: roomType.id,
      name: roomType.name,
      maxAdults: roomType.maxAdults,
      maxChildren: roomType.maxChildren,
      maxOccupancy: roomType.maxOccupancy,
    })),
    ratePlans: row.ratePlans
      .map((ratePlan) => ({
        id: ratePlan.id,
        name: ratePlan.name,
        mealPlan: ratePlan.mealPlan,
        currency: ratePlan.currency,
        cancellationPolicy: ratePlan.cancellationPolicy,
        roomTypeIds: ratePlan.roomTypes.map((link) => link.roomTypeId).sort(),
      }))
      .filter((ratePlan) => ratePlan.roomTypeIds.length > 0),
  };
}

/**
 * Sellable products of visible hotels, for search, the ARI calendar and booking: active
 * room types and active rate plans with their active room type links. Hotels that are not
 * visible are left out.
 * @param {string[]} propertyIds
 * @param {import('@prisma/client').Prisma.TransactionClient} [db]
 */
export async function listSellableProducts(propertyIds, db = prisma) {
  if (propertyIds.length === 0) return [];
  const rows = await db.property.findMany({
    where: { id: { in: propertyIds }, ...visiblePropertyWhere() },
    select: {
      id: true,
      name: true,
      currency: true,
      timezone: true,
      roomTypes: {
        where: { status: 'active' },
        select: { id: true, name: true, maxAdults: true, maxChildren: true, maxOccupancy: true },
        orderBy: { id: 'asc' },
      },
      ratePlans: {
        where: { status: 'active' },
        select: {
          id: true,
          name: true,
          mealPlan: true,
          currency: true,
          cancellationPolicy: true,
          roomTypes: { where: { roomType: { status: 'active' } }, select: { roomTypeId: true } },
        },
        orderBy: { id: 'asc' },
      },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    currency: row.currency,
    timezone: row.timezone,
    roomTypes: row.roomTypes,
    ratePlans: row.ratePlans.map(({ roomTypes, ...ratePlan }) => ({
      ...ratePlan,
      roomTypeIds: roomTypes.map((link) => link.roomTypeId),
    })),
  }));
}

/**
 * Names for booking views, in three small queries whatever the number of bookings.
 * @param {{ propertyIds: string[], roomTypeIds: string[], ratePlanIds: string[] }} ids
 */
export async function describeProducts({ propertyIds, roomTypeIds, ratePlanIds }) {
  const [properties, roomTypes, ratePlans] = await Promise.all([
    prisma.property.findMany({
      where: { id: { in: propertyIds } },
      select: { id: true, name: true, timezone: true },
    }),
    prisma.roomType.findMany({
      where: { id: { in: roomTypeIds } },
      select: { id: true, name: true },
    }),
    prisma.ratePlan.findMany({
      where: { id: { in: ratePlanIds } },
      select: { id: true, name: true, mealPlan: true },
    }),
  ]);
  const byId = (rows) => new Map(rows.map((row) => [row.id, row]));
  return { properties: byId(properties), roomTypes: byId(roomTypes), ratePlans: byId(ratePlans) };
}
