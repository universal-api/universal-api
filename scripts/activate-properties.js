/**
 * Make hotels visible to partners from the command line (the same as
 * POST /v1/admin/properties/{id}/activate):
 *   npm run activate-properties -- <propertyId>...
 *   npm run activate-properties -- --pending     every hotel still waiting for activation
 * Each change is recorded in the audit log as actor "system:cli".
 */
import { disconnectDb } from '../src/shared/db.js';
import { closeRedis } from '../src/shared/redis.js';
import * as catalog from '../src/modules/catalog/index.js';

const USAGE = 'usage: npm run activate-properties -- <propertyId>... | --pending';
const ACTOR = { actor: 'system:cli' };

async function pendingIds() {
  const ids = [];
  let cursor;
  do {
    const page = await catalog.listPropertiesForAdmin({ status: 'pending', limit: 100, cursor });
    ids.push(...page.data.map((p) => p.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return ids;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const ids = args[0] === '--pending' ? await pendingIds() : args;
  for (const id of ids) {
    const property = await catalog.setPropertyStatus(id, 'active', ACTOR);
    console.log(`active: ${property.id} ${property.name}`);
  }
  if (ids.length === 0) console.log('no pending hotels');
}

main()
  .catch((err) => {
    console.error(err.code === 'not_found' ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDb();
    await closeRedis();
  });
