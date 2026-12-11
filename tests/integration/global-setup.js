import { execSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const TEST_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://ua:ua@localhost:5432/universal_api_test';

/** Create the test database if needed and bring it to the latest migration. */
export default async function setup() {
  const url = new URL(TEST_URL);
  const dbName = url.pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(dbName)) throw new Error(`Unexpected test database name: ${dbName}`);
  url.pathname = '/postgres';

  const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
  try {
    const rows = await admin.$queryRaw`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
    // The name is checked against a strict pattern above; CREATE DATABASE cannot take a parameter.
    if (rows.length === 0) await admin.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.$disconnect();
  }

  execSync('npx prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: TEST_URL },
    stdio: 'pipe',
  });
}
