import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { config } from '../../shared/config.js';
import { getRedis } from '../../shared/redis.js';
import { now } from '../../shared/clock.js';
import { AppError, forbidden, unauthorized } from '../../shared/errors.js';
import * as mapping from '../mapping/index.js';
import * as partners from '../partners/index.js';
import { findActiveKey, keyEnvironmentAllowed, looksLikeApiKey, touchKeyUsage } from './keys.js';
import { verifyStaffToken } from './staff.js';

/**
 * @typedef {object} KeyPrincipal
 * @property {'key'} kind
 * @property {string} keyId
 * @property {'provider' | 'partner'} ownerType
 * @property {string} ownerId
 * @property {string[]} scopes
 *
 * @typedef {object} StaffPrincipal
 * @property {'staff'} kind
 * @property {string} staffId
 * @property {string} email
 * @property {'admin' | 'support'} role
 */

function bearerToken(req) {
  const header = req.get('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : null;
}

/** A valid key of any owner, or null. Environment rules apply. */
async function resolveKey(token) {
  if (!looksLikeApiKey(token)) return null;
  if (!keyEnvironmentAllowed(token)) {
    throw unauthorized(
      config.isProduction
        ? 'Test keys are not accepted in production'
        : 'Live keys are only accepted in production',
    );
  }
  return findActiveKey(token);
}

async function ownerIsActive(ownerType, ownerId) {
  const owner =
    ownerType === 'provider'
      ? await mapping.findProvider(ownerId)
      : await partners.findPartner(ownerId);
  return owner?.status === 'active';
}

/**
 * API key auth for the provider and partner route groups. The owner comes only from the
 * key (D11). A key of the other group gets 403.
 * @param {'provider' | 'partner'} group
 */
export function authenticateApiKey(group) {
  return async (req, res, next) => {
    const token = bearerToken(req);
    if (!token) throw unauthorized();
    const key = await resolveKey(token);
    if (!key) throw unauthorized();
    if (key.ownerType !== group) {
      throw forbidden(`This key cannot be used on the ${group} API`);
    }
    if (!(await ownerIsActive(key.ownerType, key.ownerId))) {
      throw forbidden('This account is suspended');
    }
    touchKeyUsage(key);
    /** @type {KeyPrincipal} */
    req.auth = {
      kind: 'key',
      keyId: key.id,
      ownerType: key.ownerType,
      ownerId: key.ownerId,
      scopes: key.scopes,
    };
    next();
  };
}

/** Staff JWT auth for the admin group. API keys are recognised and refused with 403. */
export function authenticateStaff() {
  return async (req, res, next) => {
    const token = bearerToken(req);
    if (!token) throw unauthorized();
    if (looksLikeApiKey(token)) {
      const key = await resolveKey(token);
      if (key) throw forbidden('API keys cannot use the Admin API');
      throw unauthorized();
    }
    const staff = await verifyStaffToken(token);
    /** @type {StaffPrincipal} */
    req.auth = { kind: 'staff', staffId: staff.id, email: staff.email, role: staff.role };
    next();
  };
}

/** @param {string} scope */
export function requireScope(scope) {
  return (req, res, next) => {
    if (!req.auth?.scopes?.includes(scope)) throw forbidden(`Missing scope ${scope}`);
    next();
  };
}

/** support can read, retry and resync; everything else needs admin. */
export function requireAdminRole() {
  return (req, res, next) => {
    if (req.auth?.role !== 'admin') throw forbidden('This action needs the admin role');
    next();
  };
}

/** Audit actor of the current request. */
export function actorOf(req) {
  if (req.auth?.kind === 'staff') return `staff:${req.auth.staffId}`;
  if (req.auth?.kind === 'key') return `${req.auth.ownerType}:${req.auth.ownerId}`;
  return 'anonymous';
}

function redisStore(name) {
  return new RedisStore({
    prefix: `${config.queuePrefix}:rl:${name}:`,
    sendCommand: (command, ...args) => getRedis().call(command, ...args),
  });
}

function limiter(name, limit, keyGenerator) {
  return rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    store: redisStore(name),
    keyGenerator,
    // If Redis is down, serve traffic rather than fail every request.
    passOnStoreError: true,
    handler: (req, res, next) => {
      const resetTime = req.rateLimit?.resetTime?.getTime() ?? now().getTime() + 60_000;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetTime - now().getTime()) / 1000));
      next(new AppError(429, 'rate_limited', 'Too many requests', { retryAfterSeconds }));
    },
  });
}

/**
 * Per API key or staff user, after authentication.
 * @param {'provider' | 'partner' | 'admin'} group
 * @param {number} limit requests per minute
 */
export function rateLimitPerPrincipal(group, limit) {
  return limiter(group, limit, (req) => req.auth?.keyId ?? req.auth?.staffId ?? 'anonymous');
}

/** Per client IP, for staff login. */
export function rateLimitPerIp(name, limit) {
  return limiter(name, limit, (req) => ipKeyGenerator(req.ip ?? 'unknown'));
}
