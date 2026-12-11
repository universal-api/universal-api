/**
 * Offer tokens: what a partner searched and the price we quoted, signed so the booking
 * request cannot change it. Format: base64url(JSON payload) "." base64url(HMAC-SHA256).
 * The token is not encrypted; it holds nothing secret (ids, dates, price).
 */
import { config } from '../../shared/config.js';
import { now } from '../../shared/clock.js';
import { hmacSha256, safeEqual } from '../../shared/crypto.js';
import { offerExpired, validationError } from '../../shared/errors.js';

const VERSION = 1;

const sign = (body) => hmacSha256(config.offerSigningKey, `ua-offer.${body}`).toString('base64url');

/**
 * @param {{ propertyId: string, roomTypeId: string, ratePlanId: string, checkIn: string,
 *   checkOut: string, adults: number, childAges: number[], rooms: number,
 *   totalCents: number, currency: string }} offer
 * @param {Date} [at]
 * @returns {{ offerId: string, expiresAt: Date }}
 */
export function signOffer(offer, at = now()) {
  const expiresAt = new Date(at.getTime() + config.offerTtlMinutes * 60_000);
  const payload = {
    v: VERSION,
    p: offer.propertyId,
    rt: offer.roomTypeId,
    rp: offer.ratePlanId,
    ci: offer.checkIn,
    co: offer.checkOut,
    a: offer.adults,
    c: offer.childAges,
    r: offer.rooms,
    t: offer.totalCents,
    cur: offer.currency,
    exp: Math.floor(expiresAt.getTime() / 1000),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { offerId: `${body}.${sign(body)}`, expiresAt };
}

const invalidOffer = () =>
  validationError('Invalid offerId', { fields: [{ path: 'body.offerId', message: 'invalid' }] });

/**
 * Check signature and expiry. Throws 400 for a forged or malformed token and
 * `offer_expired` (410) after its expiry.
 * @param {string} offerId
 * @param {Date} [at]
 */
export function verifyOffer(offerId, at = now()) {
  if (typeof offerId !== 'string') throw invalidOffer();
  const [body, signature, extra] = offerId.split('.');
  if (!body || !signature || extra !== undefined) throw invalidOffer();
  if (!safeEqual(signature, sign(body))) throw invalidOffer();

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw invalidOffer();
  }
  if (payload?.v !== VERSION) throw invalidOffer();
  if (at.getTime() >= payload.exp * 1000) throw offerExpired();

  return {
    propertyId: payload.p,
    roomTypeId: payload.rt,
    ratePlanId: payload.rp,
    checkIn: payload.ci,
    checkOut: payload.co,
    adults: payload.a,
    childAges: payload.c,
    rooms: payload.r,
    totalCents: payload.t,
    currency: payload.cur,
    expiresAt: new Date(payload.exp * 1000),
  };
}
