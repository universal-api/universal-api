import { prisma, isUniqueViolation } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';
import { encryptSecret, decryptSecret } from '../../shared/crypto.js';
import { invalidState, notFound } from '../../shared/errors.js';
import { assertWebhookUrlAllowed, newWebhookSecret } from '../../shared/webhook-target.js';
import {
  decodeCursor,
  newestFirstAfter,
  NEWEST_FIRST,
  parseLimit,
  toPage,
  createdAtCursor,
} from '../../shared/pagination.js';
import { recordAudit } from '../audit/index.js';

/**
 * @typedef {object} ProviderView
 * @property {string} id
 * @property {string} name
 * @property {string} code
 * @property {'active' | 'suspended'} status
 * @property {string | null} webhookUrl
 * @property {number} ackTimeoutMinutes
 * @property {string} createdAt
 */

/** @returns {ProviderView} */
function toView(row) {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    status: row.status,
    webhookUrl: row.webhookUrl,
    ackTimeoutMinutes: row.ackTimeoutMinutes,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Register a CM. Its webhook secret is returned once and stored encrypted.
 * @param {{ name: string, code: string, webhookUrl?: string | null, ackTimeoutMinutes?: number }} input
 * @param {{ actor: string }} context
 */
export async function createProvider(input, { actor }) {
  assertWebhookUrlAllowed(input.webhookUrl);
  const webhookSecret = newWebhookSecret();
  try {
    const provider = await prisma.$transaction(async (tx) => {
      const row = await tx.provider.create({
        data: {
          id: newId('prov'),
          name: input.name,
          code: input.code,
          webhookUrl: input.webhookUrl ?? null,
          webhookSecretEnc: encryptSecret(webhookSecret, config.encryptionKey),
          ackTimeoutMinutes: input.ackTimeoutMinutes ?? 15,
          createdAt: now(),
        },
      });
      await recordAudit(tx, {
        actor,
        action: 'provider.create',
        entity: 'provider',
        entityId: row.id,
        after: toView(row),
      });
      return toView(row);
    });
    return { provider, webhookSecret };
  } catch (err) {
    if (isUniqueViolation(err)) throw invalidState(`Provider code "${input.code}" is already used`);
    throw err;
  }
}

/** @param {{ limit?: unknown, cursor?: unknown }} query */
export async function listProviders(query) {
  const limit = parseLimit(query.limit);
  const rows = await prisma.provider.findMany({
    where: newestFirstAfter(decodeCursor(query.cursor)),
    orderBy: NEWEST_FIRST,
    take: limit + 1,
  });
  const page = toPage(rows, limit, createdAtCursor);
  return { data: page.data.map(toView), nextCursor: page.nextCursor };
}

/** @returns {Promise<ProviderView | null>} */
export async function findProvider(id) {
  const row = await prisma.provider.findUnique({ where: { id } });
  return row ? toView(row) : null;
}

/** @returns {Promise<ProviderView>} */
export async function getProvider(id) {
  const provider = await findProvider(id);
  if (!provider) throw notFound('Provider not found');
  return provider;
}

export async function findProviderByCode(code) {
  const row = await prisma.provider.findUnique({ where: { code } });
  return row ? toView(row) : null;
}

/**
 * Where and how to deliver a webhook to this CM.
 * @returns {Promise<{ url: string | null, secret: string } | null>}
 */
export async function getProviderWebhookTarget(id) {
  const row = await prisma.provider.findUnique({ where: { id } });
  if (!row) return null;
  return { url: row.webhookUrl, secret: decryptSecret(row.webhookSecretEnc, config.encryptionKey) };
}

/** Ack timeouts per provider, for the scheduled check. */
export async function listProviderAckTimeouts() {
  const rows = await prisma.provider.findMany({
    select: { id: true, ackTimeoutMinutes: true },
  });
  return new Map(rows.map((row) => [row.id, row.ackTimeoutMinutes]));
}
