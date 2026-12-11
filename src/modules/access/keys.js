import { prisma } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';
import { randomBase64Url, sha256Hex } from '../../shared/crypto.js';
import { notFound } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { recordAudit } from '../audit/index.js';
import * as mapping from '../mapping/index.js';
import * as partners from '../partners/index.js';

/** ua_test_ or ua_live_ followed by 32 random bytes in base64url (43 characters). */
export const API_KEY_PATTERN = /^ua_(test|live)_[A-Za-z0-9_-]{43}$/;

export const SCOPES = Object.freeze({
  provider: ['provider:write'],
  partner: ['partner:read', 'partner:book'],
});

/** @param {'test' | 'live'} environment */
export function generateApiKey(environment) {
  const plaintext = `ua_${environment}_${randomBase64Url(32)}`;
  return { plaintext, prefix: plaintext.slice(0, 12), hash: sha256Hex(plaintext) };
}

/** @param {string} token */
export function looksLikeApiKey(token) {
  return API_KEY_PATTERN.test(token);
}

/**
 * Production accepts only live keys; every other environment only test keys.
 * @param {string} token
 */
export function keyEnvironmentAllowed(token) {
  const environment = token.startsWith('ua_live_') ? 'live' : 'test';
  return config.isProduction ? environment === 'live' : environment === 'test';
}

function toView(row) {
  return {
    id: row.id,
    ownerType: row.ownerType,
    ownerId: row.ownerId,
    environment: row.environment,
    keyPrefix: row.keyPrefix,
    scopes: row.scopes,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function assertOwnerExists(ownerType, ownerId) {
  const owner =
    ownerType === 'provider'
      ? await mapping.findProvider(ownerId)
      : await partners.findPartner(ownerId);
  if (!owner) throw notFound(`${ownerType === 'provider' ? 'Provider' : 'Partner'} not found`);
}

/**
 * Issue a key. The plaintext is returned once; only its SHA-256 is stored.
 * @param {{ ownerType: 'provider' | 'partner', ownerId: string, environment: 'test' | 'live' }} input
 * @param {{ actor: string }} context
 */
export async function issueApiKey({ ownerType, ownerId, environment }, { actor }) {
  await assertOwnerExists(ownerType, ownerId);
  const generated = generateApiKey(environment);
  const key = await prisma.$transaction(async (tx) => {
    const row = await tx.apiKey.create({
      data: {
        id: newId('key'),
        ownerType,
        ownerId,
        environment,
        keyPrefix: generated.prefix,
        keyHash: generated.hash,
        scopes: SCOPES[ownerType],
        createdAt: now(),
      },
    });
    await recordAudit(tx, {
      actor,
      action: 'api_key.issue',
      entity: 'api_key',
      entityId: row.id,
      after: toView(row),
    });
    return toView(row);
  });
  return { key, apiKey: generated.plaintext };
}

/** Revoking twice is a no-op. */
export async function revokeApiKey(keyId, { actor }) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.apiKey.findUnique({ where: { id: keyId } });
    if (!before) throw notFound('Key not found');
    if (before.revokedAt) return toView(before);
    const after = await tx.apiKey.update({ where: { id: keyId }, data: { revokedAt: now() } });
    await recordAudit(tx, {
      actor,
      action: 'api_key.revoke',
      entity: 'api_key',
      entityId: keyId,
      before: toView(before),
      after: toView(after),
    });
    return toView(after);
  });
}

/** Used by the seed so re-running it leaves one usable key per owner. */
export async function revokeKeysOfOwner(ownerType, ownerId, { actor }) {
  const keys = await prisma.apiKey.findMany({
    where: { ownerType, ownerId, revokedAt: null },
    select: { id: true },
  });
  for (const key of keys) await revokeApiKey(key.id, { actor });
}

/**
 * The stored key for a plaintext token, if it exists and is not revoked.
 * @param {string} token
 */
export async function findActiveKey(token) {
  const row = await prisma.apiKey.findUnique({ where: { keyHash: sha256Hex(token) } });
  if (!row || row.revokedAt) return null;
  return row;
}

const lastTouched = new Map();
const TOUCH_INTERVAL_MS = 60_000;

/**
 * Update last_used_at at most once a minute per key: in memory per process, and in SQL
 * so several processes do not all write.
 * @param {{ id: string }} key
 */
export function touchKeyUsage(key) {
  const at = now();
  const previous = lastTouched.get(key.id);
  if (previous && at.getTime() - previous < TOUCH_INTERVAL_MS) return;
  lastTouched.set(key.id, at.getTime());
  const threshold = new Date(at.getTime() - TOUCH_INTERVAL_MS);
  prisma.apiKey
    .updateMany({
      where: { id: key.id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: threshold } }] },
      data: { lastUsedAt: at },
    })
    .catch((err) => logger.warn({ err, keyId: key.id }, 'could not update key last_used_at'));
}
