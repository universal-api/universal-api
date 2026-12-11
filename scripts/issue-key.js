/**
 * Issue an API key from the command line:
 *   npm run issue-key -- <provider|partner> <ownerId> <test|live>
 * The key is printed once. It is recorded in the audit log as actor "system:cli".
 */
import { disconnectDb } from '../src/shared/db.js';
import { closeRedis } from '../src/shared/redis.js';
import * as access from '../src/modules/access/index.js';

const USAGE = 'usage: npm run issue-key -- <provider|partner> <ownerId> <test|live>';

async function main() {
  const [ownerType, ownerId, environment] = process.argv.slice(2);
  if (
    !['provider', 'partner'].includes(ownerType) ||
    !ownerId ||
    !['test', 'live'].includes(environment)
  ) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const { key, apiKey } = await access.issueApiKey(
    { ownerType, ownerId, environment },
    { actor: 'system:cli' },
  );
  console.log(`key id: ${key.id}`);
  console.log(`scopes: ${key.scopes.join(' ')}`);
  console.log(`api key (shown once): ${apiKey}`);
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
