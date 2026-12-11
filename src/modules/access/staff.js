import argon2 from 'argon2';
import { SignJWT, jwtVerify } from 'jose';
import { prisma } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { newId } from '../../shared/ids.js';
import { now } from '../../shared/clock.js';
import { unauthorized } from '../../shared/errors.js';
import { recordAudit } from '../audit/index.js';

const ISSUER = 'universal-api';
const AUDIENCE = 'admin-api';
const jwtKey = new TextEncoder().encode(config.jwtSecret);

/** argon2id with library defaults (64 MiB, t=3, p=4). */
export function hashPassword(password) {
  return argon2.hash(password, { type: argon2.argon2id });
}

// A real hash to verify against when the email is unknown, so timing does not reveal accounts.
let dummyHash;
async function getDummyHash() {
  dummyHash ??= await hashPassword('not-a-real-password');
  return dummyHash;
}

/**
 * Create a staff user, or reset its password and role. Used by the seed.
 * @param {{ email: string, password: string, role: 'admin' | 'support' }} input
 */
export async function ensureStaffUser({ email, password, role }) {
  const normalized = email.trim().toLowerCase();
  const passwordHash = await hashPassword(password);
  const row = await prisma.staffUser.upsert({
    where: { email: normalized },
    create: { id: newId('stf'), email: normalized, role, passwordHash, createdAt: now() },
    update: { role, passwordHash },
  });
  return { id: row.id, email: row.email, role: row.role };
}

/**
 * Email and password to a 15-minute token.
 * @param {string} email
 * @param {string} password
 */
export async function login(email, password) {
  const user = await prisma.staffUser.findUnique({ where: { email: email.trim().toLowerCase() } });
  const valid = user
    ? await argon2.verify(user.passwordHash, password)
    : await argon2.verify(await getDummyHash(), password).then(() => false);
  if (!user || !valid) throw unauthorized('Invalid email or password');

  const issuedAt = now();
  const expiresAt = new Date(issuedAt.getTime() + config.staffTokenTtlMinutes * 60_000);
  const token = await new SignJWT({ role: user.role, email: user.email })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(Math.floor(issuedAt.getTime() / 1000))
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(jwtKey);

  await prisma.$transaction(async (tx) => {
    await tx.staffUser.update({ where: { id: user.id }, data: { lastLoginAt: issuedAt } });
    await recordAudit(tx, {
      actor: `staff:${user.id}`,
      action: 'staff.login',
      entity: 'staff_user',
      entityId: user.id,
    });
  });

  return {
    token,
    expiresAt: expiresAt.toISOString(),
    staff: { id: user.id, email: user.email, role: user.role },
  };
}

/**
 * @param {string} token
 * @returns {Promise<{ id: string, email: string, role: 'admin' | 'support' }>}
 */
export async function verifyStaffToken(token) {
  try {
    const { payload } = await jwtVerify(token, jwtKey, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
      currentDate: now(),
    });
    if (payload.role !== 'admin' && payload.role !== 'support') throw new Error('bad role');
    return { id: String(payload.sub), email: String(payload.email), role: payload.role };
  } catch {
    throw unauthorized('Invalid or expired staff token');
  }
}

/**
 * Staff credentials for Bull Board's HTTP Basic auth.
 * @returns {Promise<{ id: string, email: string, role: string } | null>}
 */
export async function verifyStaffPassword(email, password) {
  const user = await prisma.staffUser.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!user) {
    await argon2.verify(await getDummyHash(), password);
    return null;
  }
  return (await argon2.verify(user.passwordHash, password))
    ? { id: user.id, email: user.email, role: user.role }
    : null;
}
