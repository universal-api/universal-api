/**
 * Seed: the first admin, the Mock CM provider, Mock Partner A and B, one test key each,
 * and .env.sim with the keys and webhook secrets the simulators need.
 *
 * Safe to re-run: accounts are reused, their old keys are revoked and new ones issued
 * (plaintext keys are never stored, so they cannot be recovered).
 */
import { writeFileSync } from 'node:fs';
import { config } from '../src/shared/config.js';
import { disconnectDb } from '../src/shared/db.js';
import { closeRedis } from '../src/shared/redis.js';
import * as access from '../src/modules/access/index.js';
import * as mapping from '../src/modules/mapping/index.js';
import * as partners from '../src/modules/partners/index.js';

const ACTOR = 'system:seed';
const SIM_ENV_FILE = process.env.SIM_ENV_FILE ?? '.env.sim';
const KEY_ENVIRONMENT = config.isProduction ? 'live' : 'test';

const MOCK_CM = {
  name: 'Mock CM',
  code: 'mock-cm',
  webhookUrl: process.env.MOCK_CM_WEBHOOK_URL ?? 'http://mock-cm:4001/webhooks',
};

const MOCK_PARTNERS = [
  {
    envPrefix: 'PARTNER_A',
    name: 'Mock Partner A',
    legalName: 'Mock Partner A LLC',
    taxId: 'GE-000000001',
    billingEmail: 'billing-a@partner.example',
    webhookUrl: process.env.MOCK_PARTNER_A_WEBHOOK_URL ?? 'http://mock-partner:4002/webhooks/a',
  },
  {
    envPrefix: 'PARTNER_B',
    name: 'Mock Partner B',
    legalName: 'Mock Partner B LLC',
    taxId: 'GE-000000002',
    billingEmail: 'billing-b@partner.example',
    webhookUrl: process.env.MOCK_PARTNER_B_WEBHOOK_URL ?? 'http://mock-partner:4002/webhooks/b',
  },
];

async function seedAdmin() {
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD are required');
  if (password.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters');
  const admin = await access.ensureStaffUser({ email, password, role: 'admin' });
  console.log(`admin: ${admin.email}`);
}

async function seedProvider() {
  let provider = await mapping.findProviderByCode(MOCK_CM.code);
  if (!provider) provider = (await mapping.createProvider(MOCK_CM, { actor: ACTOR })).provider;
  const target = await mapping.getProviderWebhookTarget(provider.id);
  await access.revokeKeysOfOwner('provider', provider.id, { actor: ACTOR });
  const { apiKey } = await access.issueApiKey(
    { ownerType: 'provider', ownerId: provider.id, environment: KEY_ENVIRONMENT },
    { actor: ACTOR },
  );
  console.log(`provider: ${provider.name} (${provider.id})`);
  return {
    MOCK_CM_PROVIDER_ID: provider.id,
    MOCK_CM_API_KEY: apiKey,
    MOCK_CM_WEBHOOK_SECRET: target.secret,
  };
}

async function seedPartner(definition) {
  const { envPrefix, ...input } = definition;
  let partner = await partners.findPartnerByName(input.name);
  if (!partner) partner = (await partners.createPartner(input, { actor: ACTOR })).partner;
  const target = await partners.getPartnerWebhookTarget(partner.id);
  await access.revokeKeysOfOwner('partner', partner.id, { actor: ACTOR });
  const { apiKey } = await access.issueApiKey(
    { ownerType: 'partner', ownerId: partner.id, environment: KEY_ENVIRONMENT },
    { actor: ACTOR },
  );
  console.log(`partner: ${partner.name} (${partner.id})`);
  return {
    [`${envPrefix}_ID`]: partner.id,
    [`${envPrefix}_API_KEY`]: apiKey,
    [`${envPrefix}_WEBHOOK_SECRET`]: target.secret,
  };
}

async function main() {
  await seedAdmin();
  const values = { ...(await seedProvider()) };
  for (const definition of MOCK_PARTNERS) Object.assign(values, await seedPartner(definition));

  const lines = [
    '# Written by prisma/seed.js. Keys and secrets of the simulators. Do not commit.',
    'UA_BASE_URL=http://api:3000/v1',
    ...Object.entries(values).map(([name, value]) => `${name}=${value}`),
  ];
  writeFileSync(SIM_ENV_FILE, `${lines.join('\n')}\n`, { mode: 0o600 });
  console.log(`wrote ${SIM_ENV_FILE}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDb();
    await closeRedis();
  });
