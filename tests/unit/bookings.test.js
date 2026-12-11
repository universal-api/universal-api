import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AWAITING_ACK,
  STATUS,
  TRANSITIONS,
  assertTransition,
  canTransition,
} from '../../src/modules/bookings/booking.states.js';
import { penaltyFor } from '../../src/modules/bookings/lifecycle.js';
import { signatureHeader } from '../../src/modules/delivery/outbox.js';
import { API_KEY_PATTERN, generateApiKey, looksLikeApiKey } from '../../src/modules/access/keys.js';
import { sha256Hex } from '../../src/shared/crypto.js';
import { todayIn, toDbDate } from '../../src/shared/dates.js';
import { verifySignature } from '../../tools/mock-cm/lib/signature.js';

describe('booking state machine', () => {
  it('allows exactly the documented transitions', () => {
    const allowed = Object.entries(TRANSITIONS).flatMap(([from, tos]) =>
      tos.map((to) => `${from}->${to}`),
    );
    expect(allowed.sort()).toEqual(
      [
        'pending->confirmed',
        'pending->rejected',
        'confirmed->cancel_pending',
        'cancel_pending->cancelled',
        'cancel_pending->confirmed',
      ].sort(),
    );
    const all = Object.values(STATUS);
    for (const from of all) {
      for (const to of all) {
        expect(canTransition(from, to)).toBe(allowed.includes(`${from}->${to}`));
      }
    }
    expect(canTransition('unknown', 'confirmed')).toBe(false);
  });

  it('refuses other transitions with 409 invalid_state', () => {
    expect(() => assertTransition('pending', 'cancel_pending')).toThrow(
      expect.objectContaining({ status: 409, code: 'invalid_state' }),
    );
    expect(() => assertTransition('cancelled', 'confirmed')).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    expect(() => assertTransition('pending', 'confirmed')).not.toThrow();
  });

  it('waits for an ack in pending and cancel_pending only', () => {
    expect([...AWAITING_ACK].sort()).toEqual(['cancel_pending', 'pending']);
  });
});

describe('cancellation penalty', () => {
  // Check-in 10 March 2027, three nights at 80, 90, 100, two rooms: total 540.00.
  const booking = (policy) => ({
    checkIn: toDbDate('2027-03-10'),
    roomsCount: 2,
    totalAmount: '540.00',
    cancellationPolicy: policy,
    rooms: [
      {
        nightlyPrices: [
          { date: '2027-03-10', amount: '80.00' },
          { date: '2027-03-11', amount: '90.00' },
          { date: '2027-03-12', amount: '100.00' },
        ],
      },
    ],
  });
  const flexible = booking({ freeUntilDaysBefore: 3, penalty: { type: 'nights', value: 1 } });

  it('is free up to and including check-in minus N days, then the first nights times rooms', () => {
    expect(penaltyFor(flexible, '2027-03-01')).toBe(0);
    expect(penaltyFor(flexible, '2027-03-07')).toBe(0);
    expect(penaltyFor(flexible, '2027-03-08')).toBe(16_000);
    expect(penaltyFor(flexible, '2027-03-10')).toBe(16_000);
    const twoNights = booking({ freeUntilDaysBefore: 3, penalty: { type: 'nights', value: 2 } });
    expect(penaltyFor(twoNights, '2027-03-09')).toBe(34_000);
  });

  it('charges a percentage rounded half-up, and 100% for non-refundable', () => {
    const percent = booking({ freeUntilDaysBefore: 7, penalty: { type: 'percent', value: 33 } });
    expect(penaltyFor(percent, '2027-03-03')).toBe(0);
    expect(penaltyFor(percent, '2027-03-04')).toBe(17_820);
    const odd = {
      ...booking({ freeUntilDaysBefore: null, penalty: { type: 'percent', value: 50 } }),
      totalAmount: '0.03',
    };
    expect(penaltyFor(odd, '2027-01-01')).toBe(2);
    const nonRefundable = booking({
      freeUntilDaysBefore: null,
      penalty: { type: 'percent', value: 100 },
    });
    expect(penaltyFor(nonRefundable, '2027-01-01')).toBe(54_000);
  });

  it('uses the hotel-local date: 20:30 UTC is already the next day in Tbilisi (UTC+4)', () => {
    // 6 March 20:30 UTC = 7 March 00:30 in Tbilisi: still free (free until 7 March).
    const evening6 = new Date('2027-03-06T20:30:00Z');
    expect(todayIn('Asia/Tbilisi', evening6)).toBe('2027-03-07');
    expect(penaltyFor(flexible, todayIn('Asia/Tbilisi', evening6))).toBe(0);
    // 7 March 20:30 UTC: the UTC date is still within the free period, but in Tbilisi it is
    // 8 March, so the penalty applies.
    const evening7 = new Date('2027-03-07T20:30:00Z');
    expect(evening7.toISOString().slice(0, 10)).toBe('2027-03-07');
    expect(penaltyFor(flexible, todayIn('Asia/Tbilisi', evening7))).toBe(16_000);
    // West of UTC the local date lags: 8 March 02:00 UTC is still 7 March in New York.
    expect(
      penaltyFor(flexible, todayIn('America/New_York', new Date('2027-03-08T02:00:00Z'))),
    ).toBe(0);
  });
});

describe('webhook signature', () => {
  const secret = 'whsec_unit_test_secret';
  const body = JSON.stringify({ event: 'booking.created', bookingId: 'bk_1' });

  it('is t=<seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">', () => {
    const t = 1_800_000_000;
    const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    expect(signatureHeader(secret, body, t)).toBe(`t=${t},v1=${expected}`);
  });

  it('verifies with the right secret inside the 300-second window only', () => {
    const t = Math.floor(Date.now() / 1000);
    expect(verifySignature(secret, signatureHeader(secret, body, t), body)).toEqual({ ok: true });
    expect(verifySignature('whsec_other', signatureHeader(secret, body, t), body).ok).toBe(false);
    expect(verifySignature(secret, signatureHeader(secret, body, t), `${body} `).ok).toBe(false);
    expect(verifySignature(secret, signatureHeader(secret, body, t - 301), body).ok).toBe(false);
    expect(verifySignature(secret, 'v1=abc', body).ok).toBe(false);
    expect(verifySignature(secret, undefined, body).ok).toBe(false);
  });
});

describe('API key generation', () => {
  it('makes prefixed keys from 32 random bytes and stores only their SHA-256', () => {
    const keys = Array.from({ length: 50 }, () => generateApiKey('test'));
    for (const key of keys) {
      expect(key.plaintext).toMatch(API_KEY_PATTERN);
      expect(key.plaintext.startsWith('ua_test_')).toBe(true);
      expect(Buffer.from(key.plaintext.slice(8), 'base64url')).toHaveLength(32);
      expect(key.prefix).toBe(key.plaintext.slice(0, 12));
      expect(key.hash).toBe(sha256Hex(key.plaintext));
      expect(key.hash).not.toContain(key.plaintext.slice(8));
    }
    expect(new Set(keys.map((k) => k.plaintext)).size).toBe(50);
    expect(generateApiKey('live').plaintext.startsWith('ua_live_')).toBe(true);
  });

  it('recognises key-shaped tokens only', () => {
    expect(looksLikeApiKey(generateApiKey('live').plaintext)).toBe(true);
    expect(looksLikeApiKey('ua_prod_' + 'a'.repeat(43))).toBe(false);
    expect(looksLikeApiKey('ua_test_short')).toBe(false);
    expect(looksLikeApiKey('Bearer ua_test_x')).toBe(false);
  });
});
