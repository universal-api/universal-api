import { prisma } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { newId } from '../../shared/ids.js';
import { encryptSecret, decryptSecret } from '../../shared/crypto.js';
import { notFound } from '../../shared/errors.js';
import { now } from '../../shared/clock.js';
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
 * @typedef {object} PartnerView
 * @property {string} id
 * @property {string} name
 * @property {string} legalName
 * @property {string} taxId
 * @property {string} billingEmail
 * @property {'active' | 'suspended'} status
 * @property {string | null} webhookUrl
 * @property {string} createdAt
 */

/** @returns {PartnerView} */
function toView(row) {
  return {
    id: row.id,
    name: row.name,
    legalName: row.legalName,
    taxId: row.taxId,
    billingEmail: row.billingEmail,
    status: row.status,
    webhookUrl: row.webhookUrl,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Register a partner. The webhook secret is returned once and stored encrypted.
 * @param {{ name: string, legalName: string, taxId: string, billingEmail: string,
 *   webhookUrl?: string | null }} input
 * @param {{ actor: string }} context
 */
export async function createPartner(input, { actor }) {
  assertWebhookUrlAllowed(input.webhookUrl);
  const webhookSecret = newWebhookSecret();
  const partner = await prisma.$transaction(async (tx) => {
    const row = await tx.partner.create({
      data: {
        id: newId('ptn'),
        name: input.name,
        legalName: input.legalName,
        taxId: input.taxId,
        billingEmail: input.billingEmail,
        webhookUrl: input.webhookUrl ?? null,
        webhookSecretEnc: encryptSecret(webhookSecret, config.encryptionKey),
        createdAt: now(),
      },
    });
    await recordAudit(tx, {
      actor,
      action: 'partner.create',
      entity: 'partner',
      entityId: row.id,
      after: toView(row),
    });
    return toView(row);
  });
  return { partner, webhookSecret };
}

/** @param {{ limit?: unknown, cursor?: unknown }} query */
export async function listPartners(query) {
  const limit = parseLimit(query.limit);
  const rows = await prisma.partner.findMany({
    where: newestFirstAfter(decodeCursor(query.cursor)),
    orderBy: NEWEST_FIRST,
    take: limit + 1,
  });
  const page = toPage(rows, limit, createdAtCursor);
  return { data: page.data.map(toView), nextCursor: page.nextCursor };
}

/** @returns {Promise<PartnerView | null>} */
export async function findPartner(id) {
  const row = await prisma.partner.findUnique({ where: { id } });
  return row ? toView(row) : null;
}

/** @returns {Promise<PartnerView>} */
export async function getPartner(id) {
  const partner = await findPartner(id);
  if (!partner) throw notFound('Partner not found');
  return partner;
}

/** Used by the seed to stay idempotent. */
export async function findPartnerByName(name) {
  const row = await prisma.partner.findFirst({ where: { name }, orderBy: { createdAt: 'asc' } });
  return row ? toView(row) : null;
}

/**
 * The billing block copied into booking.created, so the hotel can invoice the partner (D10).
 * @param {string} id
 * @param {typeof prisma | import('@prisma/client').Prisma.TransactionClient} [db]
 */
export async function getPartnerBilling(id, db = prisma) {
  const row = await db.partner.findUnique({ where: { id } });
  if (!row) throw notFound('Partner not found');
  return {
    name: row.name,
    legalName: row.legalName,
    taxId: row.taxId,
    billingEmail: row.billingEmail,
  };
}

/**
 * Where and how to deliver a webhook to this partner.
 * @returns {Promise<{ url: string | null, secret: string } | null>}
 */
export async function getPartnerWebhookTarget(id) {
  const row = await prisma.partner.findUnique({ where: { id } });
  if (!row) return null;
  return { url: row.webhookUrl, secret: decryptSecret(row.webhookSecretEnc, config.encryptionKey) };
}
