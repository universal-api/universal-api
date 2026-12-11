import { describe, expect, it, afterEach } from 'vitest';
import { toCents, formatCents, money, percentOf, sumCents } from '../../src/shared/money.js';
import {
  addDays,
  daysBetween,
  datesInRange,
  stayNights,
  isValidDate,
  isValidTimeZone,
  todayIn,
  toDbDate,
  fromDbDate,
} from '../../src/shared/dates.js';
import {
  encryptSecret,
  decryptSecret,
  canonicalJson,
  sha256Hex,
  safeEqual,
} from '../../src/shared/crypto.js';
import { newId } from '../../src/shared/ids.js';
import { loadConfig, ConfigError } from '../../src/shared/config.js';
import { now, freezeClock, resetClock } from '../../src/shared/clock.js';
import { toAppError } from '../../src/shared/http.js';
import { AppError } from '../../src/shared/errors.js';
import { encodeCursor, decodeCursor, parseLimit, toPage } from '../../src/shared/pagination.js';

describe('money', () => {
  it('parses decimal strings to integer cents without floats', () => {
    expect(toCents('80.00')).toBe(8000);
    expect(toCents('0.10')).toBe(10);
    expect(toCents('19.9')).toBe(1990);
    expect(toCents('7')).toBe(700);
    expect(toCents('9999999999.99')).toBe(999_999_999_999);
  });

  it('accepts Prisma Decimal-like values', () => {
    expect(toCents({ toFixed: () => '80.50' })).toBe(8050);
  });

  it('rejects malformed amounts', () => {
    for (const bad of ['', '-1.00', '1.234', '1e3', 'abc', ' 1.00']) {
      expect(() => toCents(bad)).toThrow();
    }
    expect(() => toCents(80)).toThrow(TypeError);
  });

  it('formats cents with exactly two decimals', () => {
    expect(formatCents(8000)).toBe('80.00');
    expect(formatCents(5)).toBe('0.05');
    expect(formatCents(123456)).toBe('1234.56');
    expect(formatCents(-150)).toBe('-1.50');
    expect(() => formatCents(1.5)).toThrow();
    expect(money(24000, 'USD')).toEqual({ amount: '240.00', currency: 'USD' });
  });

  it('rounds percentages half-up to the cent', () => {
    expect(percentOf(24000, 100)).toBe(24000);
    expect(percentOf(24000, 50)).toBe(12000);
    expect(percentOf(333, 50)).toBe(167); // 166.5 -> 167
    expect(percentOf(331, 50)).toBe(166); // 165.5 -> 166
    expect(percentOf(101, 10)).toBe(10); // 10.1 -> 10
    expect(percentOf(105, 10)).toBe(11); // 10.5 -> 11
    expect(percentOf(0, 30)).toBe(0);
    expect(sumCents([100, 250, 1])).toBe(351);
  });
});

describe('dates', () => {
  it('validates calendar dates strictly', () => {
    expect(isValidDate('2027-06-15')).toBe(true);
    expect(isValidDate('2028-02-29')).toBe(true);
    expect(isValidDate('2027-02-29')).toBe(false);
    expect(isValidDate('2027-6-15')).toBe(false);
    expect(isValidDate('2027-13-01')).toBe(false);
    expect(isValidDate(null)).toBe(false);
  });

  it('does day arithmetic across month, year and DST boundaries', () => {
    expect(addDays('2027-01-31', 1)).toBe('2027-02-01');
    expect(addDays('2027-12-31', 1)).toBe('2028-01-01');
    expect(addDays('2027-03-28', 1)).toBe('2027-03-29'); // EU DST switch
    expect(addDays('2027-06-15', -3)).toBe('2027-06-12');
    expect(daysBetween('2027-06-15', '2027-06-18')).toBe(3);
  });

  it('expands inclusive ranges and stay nights', () => {
    expect(datesInRange('2027-06-15', '2027-06-17')).toEqual([
      '2027-06-15',
      '2027-06-16',
      '2027-06-17',
    ]);
    expect(datesInRange('2027-06-15', '2027-06-15')).toEqual(['2027-06-15']);
    expect(stayNights('2027-06-15', '2027-06-18')).toEqual([
      '2027-06-15',
      '2027-06-16',
      '2027-06-17',
    ]);
    expect(stayNights('2027-06-15', '2027-06-15')).toEqual([]);
  });

  it('computes today in the hotel time zone, not the server zone', () => {
    // 21:30 UTC on 14 June is already 15 June in Tbilisi (UTC+4) but still 14 June in New York.
    const at = new Date('2027-06-14T21:30:00Z');
    expect(todayIn('Asia/Tbilisi', at)).toBe('2027-06-15');
    expect(todayIn('America/New_York', at)).toBe('2027-06-14');
    expect(todayIn('UTC', at)).toBe('2027-06-14');
    expect(isValidTimeZone('Asia/Tbilisi')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });

  it('round-trips DATE column values', () => {
    expect(fromDbDate(toDbDate('2027-06-15'))).toBe('2027-06-15');
    expect(fromDbDate(null)).toBe(null);
  });
});

describe('crypto', () => {
  const key = Buffer.alloc(32, 7);

  it('encrypts and decrypts webhook secrets with AES-256-GCM', () => {
    const blob = encryptSecret('whsec_abc', key);
    expect(blob).not.toContain('whsec_abc');
    expect(blob.startsWith('v1.')).toBe(true);
    expect(decryptSecret(blob, key)).toBe('whsec_abc');
    // A fresh IV every time.
    expect(encryptSecret('whsec_abc', key)).not.toBe(blob);
  });

  it('refuses tampered ciphertext and wrong keys', () => {
    const blob = encryptSecret('whsec_abc', key);
    const parts = blob.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => decryptSecret(parts.join('.'), key)).toThrow();
    expect(() => decryptSecret(blob, Buffer.alloc(32, 8))).toThrow();
  });

  it('builds canonical JSON independent of key order', () => {
    const a = canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } });
    const b = canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 });
    expect(a).toBe(b);
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(sha256Hex('abc')).toHaveLength(64);
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('ids', () => {
  it('generates prefixed opaque ids', () => {
    const id = newId('bk');
    expect(id).toMatch(/^bk_[0-9a-z]{19}$/);
    expect(newId('bk')).not.toBe(id);
    expect(() => newId('nope')).toThrow();
  });
});

describe('clock', () => {
  afterEach(() => resetClock());

  it('can be frozen by tests', () => {
    freezeClock('2027-01-01T00:00:00Z');
    expect(now().toISOString()).toBe('2027-01-01T00:00:00.000Z');
    resetClock();
    expect(now().getFullYear()).toBeGreaterThanOrEqual(2026);
  });
});

describe('config', () => {
  const valid = {
    DATABASE_URL: 'postgresql://x',
    REDIS_URL: 'redis://x',
    APP_ENCRYPTION_KEY: 'a'.repeat(64),
    OFFER_SIGNING_KEY: 'o'.repeat(32),
    JWT_SECRET: 'j'.repeat(32),
  };

  it('loads a valid environment with defaults', () => {
    const config = loadConfig(valid);
    expect(config.appEnv).toBe('development');
    expect(config.encryptionKey).toHaveLength(32);
    expect(config.rateLimits.partner).toBe(600);
    expect(config.webhooks.retrySchedule).toEqual([10, 30, 120, 600, 1800, 3600, 10800, 21600]);
  });

  it('fails fast listing every problem', () => {
    let error;
    try {
      loadConfig({ ...valid, JWT_SECRET: 'short', APP_ENCRYPTION_KEY: 'nope', APP_ENV: 'prod' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.problems).toHaveLength(3);
    expect(error.message).toContain('JWT_SECRET');
    expect(() => loadConfig({})).toThrow(/DATABASE_URL is required/);
  });
});

describe('error mapping', () => {
  it('maps OpenAPI validator errors to validation_error with field paths', () => {
    const err = toAppError({
      status: 400,
      errors: [{ path: '/body/rooms/0/adults', message: 'must be >= 1' }],
    });
    expect(err.code).toBe('validation_error');
    expect(err.details.fields).toEqual([{ path: 'body.rooms.0.adults', message: 'must be >= 1' }]);
  });

  it('maps body parser and unknown errors without leaking internals', () => {
    expect(toAppError({ type: 'entity.too.large' }).status).toBe(413);
    expect(toAppError({ type: 'entity.parse.failed' }).code).toBe('validation_error');
    const internal = toAppError(new Error('connection string postgres://secret'));
    expect(internal.code).toBe('internal_error');
    expect(internal.message).toBe('Internal error');
    const app = new AppError(409, 'price_changed', 'x');
    expect(toAppError(app)).toBe(app);
  });
});

describe('pagination', () => {
  it('encodes cursors opaquely and rejects garbage', () => {
    const cursor = encodeCursor({ c: '2027-01-01T00:00:00.000Z', i: 'bk_1' });
    expect(decodeCursor(cursor)).toEqual({ c: '2027-01-01T00:00:00.000Z', i: 'bk_1' });
    expect(decodeCursor(undefined)).toBe(null);
    expect(() => decodeCursor('%%%')).toThrow(AppError);
  });

  it('limits pages and returns a cursor only when more rows exist', () => {
    expect(parseLimit(undefined)).toBe(50);
    expect(() => parseLimit('101')).toThrow(AppError);
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(toPage(rows, 2, (row) => ({ i: row.id })).nextCursor).not.toBe(null);
    expect(toPage(rows, 3, (row) => ({ i: row.id })).nextCursor).toBe(null);
  });
});
