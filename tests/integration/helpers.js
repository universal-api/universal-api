import { prisma } from '../../src/shared/db.js';

/** Empty every table except Prisma's migration log. */
export async function resetDatabase() {
  const tables = await prisma.$queryRaw`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const list = tables.map((row) => `"${row.tablename}"`).join(', ');
  // Table names come from the catalog above, not from input.
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}
