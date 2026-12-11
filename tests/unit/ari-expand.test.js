import { describe, expect, it } from 'vitest';
import {
  expandAvailability,
  expandRates,
  expandRestrictions,
} from '../../src/modules/ari/expand.js';

describe('range expansion', () => {
  it('sets the same value on every night of an inclusive range', () => {
    const rows = expandAvailability([
      { roomTypeId: 'rt_1', dateFrom: '2027-06-15', dateTo: '2027-06-17', count: 4 },
    ]);
    expect(rows).toEqual([
      { roomTypeId: 'rt_1', date: '2027-06-15', count: 4 },
      { roomTypeId: 'rt_1', date: '2027-06-16', count: 4 },
      { roomTypeId: 'rt_1', date: '2027-06-17', count: 4 },
    ]);
  });

  it('lets a later item win inside one message', () => {
    const rows = expandAvailability([
      { roomTypeId: 'rt_1', dateFrom: '2027-06-15', dateTo: '2027-06-17', count: 4 },
      { roomTypeId: 'rt_1', dateFrom: '2027-06-16', dateTo: '2027-06-16', count: 0 },
      { roomTypeId: 'rt_2', dateFrom: '2027-06-16', dateTo: '2027-06-16', count: 9 },
    ]);
    const byKey = Object.fromEntries(rows.map((r) => [`${r.roomTypeId}|${r.date}`, r.count]));
    expect(byKey).toEqual({
      'rt_1|2027-06-15': 4,
      'rt_1|2027-06-16': 0,
      'rt_1|2027-06-17': 4,
      'rt_2|2027-06-16': 9,
    });
  });

  it('expands rates per night and per adult count, normalising amounts', () => {
    const rows = expandRates([
      {
        roomTypeId: 'rt_1',
        ratePlanId: 'rp_1',
        dateFrom: '2027-06-15',
        dateTo: '2027-06-16',
        prices: [
          { adults: 1, amount: '70' },
          { adults: 2, amount: '80.5' },
        ],
      },
    ]);
    expect(rows).toHaveLength(4);
    expect(rows.find((r) => r.date === '2027-06-16' && r.adults === 2).amount).toBe('80.50');
    expect(rows.find((r) => r.adults === 1).amount).toBe('70.00');
  });

  it('merges restriction fields: omitted fields stay omitted, explicit null is kept', () => {
    const rows = expandRestrictions([
      {
        roomTypeId: 'rt_1',
        ratePlanId: 'rp_1',
        dateFrom: '2027-06-14',
        dateTo: '2027-06-15',
        minStay: 2,
      },
      {
        roomTypeId: 'rt_1',
        ratePlanId: 'rp_1',
        dateFrom: '2027-06-15',
        dateTo: '2027-06-15',
        closed: true,
        maxStay: null,
      },
    ]);
    const night14 = rows.find((r) => r.date === '2027-06-14');
    const night15 = rows.find((r) => r.date === '2027-06-15');
    expect(night14.fields).toEqual({ minStay: 2 });
    expect(night15.fields).toEqual({ minStay: 2, closed: true, maxStay: null });
    expect('closedToArrival' in night15.fields).toBe(false);
  });

  it('handles empty lists', () => {
    expect(expandAvailability([])).toEqual([]);
    expect(expandRates([])).toEqual([]);
    expect(expandRestrictions([])).toEqual([]);
  });
});
