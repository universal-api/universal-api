import { PrismaClient, Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { config } from './config.js';

export { Prisma };

export const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: config.databaseUrl, max: config.dbPoolMax }),
});

/** Interactive transactions used for bulk work need more than Prisma's 5 s default. */
export const LONG_TX = Object.freeze({ maxWait: 10_000, timeout: 60_000 });

/**
 * Postgres SQLSTATE of an error, wherever the driver adapter put it.
 * @param {any} err
 * @returns {string | undefined}
 */
export function pgErrorCode(err) {
  return (
    err?.meta?.driverAdapterError?.cause?.originalCode ??
    err?.meta?.driverAdapterError?.cause?.code ??
    err?.cause?.originalCode ??
    err?.cause?.code ??
    (typeof err?.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) ? err.code : undefined)
  );
}

/** Unique violation, from a Prisma model call or a raw query. */
export function isUniqueViolation(err) {
  return err?.code === 'P2002' || pgErrorCode(err) === '23505';
}

const TRANSIENT_PRISMA_CODES = new Set([
  'P1001',
  'P1002',
  'P1008',
  'P1017',
  'P2024',
  'P2028',
  'P2034',
]);
const TRANSIENT_PG_CLASSES = ['08', '40', '53', '57'];

/** Errors worth retrying: connection loss, timeouts, deadlocks, serialization failures. */
export function isTransientDbError(err) {
  if (TRANSIENT_PRISMA_CODES.has(err?.code)) return true;
  const code = pgErrorCode(err);
  return Boolean(code && TRANSIENT_PG_CLASSES.some((cls) => code.startsWith(cls)));
}

export async function pingDb() {
  await prisma.$queryRaw`SELECT 1`;
}

export async function disconnectDb() {
  await prisma.$disconnect();
}

/**
 * Serialize work on one hotel: ARI processing and product sync for the same property run
 * one at a time, different properties in parallel. Released at commit or rollback.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {string} propertyId
 */
export async function lockProperty(tx, propertyId) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${propertyId}, 0))`;
}
