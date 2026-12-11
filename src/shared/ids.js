import { randomBytes } from 'node:crypto';

/** Prefixes of our opaque ids. */
export const ID_PREFIX = Object.freeze({
  property: 'prop',
  roomType: 'rt',
  ratePlan: 'rp',
  booking: 'bk',
  bookingRoom: 'bkr',
  bookingEvent: 'bke',
  message: 'msg',
  delivery: 'dlv',
  provider: 'prov',
  partner: 'ptn',
  key: 'key',
  connection: 'conn',
  externalRef: 'ref',
  staff: 'stf',
  certificationRun: 'cert',
  certificationCase: 'cc',
  audit: 'aud',
  request: 'req',
});

const KNOWN_PREFIXES = new Set(Object.values(ID_PREFIX));

/**
 * 96 random bits, base36, fixed length, so ids sort-of look alike and never collide in practice.
 * @param {string} prefix
 */
export function newId(prefix) {
  if (!KNOWN_PREFIXES.has(prefix)) throw new Error(`Unknown id prefix: ${prefix}`);
  const value = BigInt(`0x${randomBytes(12).toString('hex')}`)
    .toString(36)
    .padStart(19, '0');
  return `${prefix}_${value}`;
}
