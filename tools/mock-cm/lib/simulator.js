/**
 * The mock channel manager. Holds the hotels' "PMS" state (base ARI plus overrides) and
 * talks to the Universal API only through the public Provider API.
 *
 * Phase-independent parts: product sync, full ARI load, single updates and chaos modes.
 * Booking handling (webhooks, acks, pull) lives in bookings.js.
 */
import { randomUUID } from 'node:crypto';
import {
  addDays,
  baseAvailability,
  basePrice,
  compress,
  datesBetween,
  publicProduct,
  todayIn,
} from './data.js';

const TERMINAL = new Set(['processed', 'failed']);

/**
 * @param {{ client: ReturnType<typeof import('./client.js').createClient>,
 *   hotels: any[], days?: number, maxItemsPerMessage?: number,
 *   log?: (msg: string, fields?: object) => void }} options
 */
export function createSimulator({
  client,
  days = 365,
  maxItemsPerMessage = 500,
  log = () => {},
  hotels: fixtures,
}) {
  // Own copy: burst adds synthetic hotels without touching the caller's fixtures.
  const hotels = [...fixtures];
  const byCode = new Map(hotels.map((hotel) => [hotel.propertyCode, hotel]));
  /** Per-date overrides set through update(): `${code}|${rt}|${date}` -> count, etc. */
  const availabilityOverrides = new Map();
  const priceOverrides = new Map();
  /** Rooms sold through bookings, per `${code}|${rt}|${date}`. */
  const sold = new Map();
  const sentMessages = [];

  function hotel(code) {
    const found = byCode.get(code);
    if (!found) throw Object.assign(new Error(`Unknown hotel ${code}`), { status: 404 });
    return found;
  }

  const messageId = () => `mockcm-${randomUUID()}`;

  function availabilityOn(h, roomType, date) {
    const key = `${h.propertyCode}|${roomType.roomTypeCode}|${date}`;
    const total = availabilityOverrides.get(key) ?? baseAvailability(h, roomType, date);
    return Math.max(0, total - (sold.get(key) ?? 0));
  }

  function pricesOn(h, roomType, ratePlan, date) {
    const prices = [];
    for (let adults = 1; adults <= roomType.maxAdults; adults += 1) {
      const key = `${h.propertyCode}|${roomType.roomTypeCode}|${ratePlan.ratePlanCode}|${date}|${adults}`;
      prices.push({
        adults,
        amount: priceOverrides.get(key) ?? basePrice(h, roomType, ratePlan, date, adults),
      });
    }
    return prices;
  }

  /** Build full-state ARI items for a date range of one hotel. */
  function buildAri(h, from, to) {
    const dates = datesBetween(from, to);
    const availability = [];
    const rates = [];
    const restrictions = [];
    for (const roomType of h.roomTypes) {
      for (const range of compress(dates, (date) => availabilityOn(h, roomType, date))) {
        availability.push({
          roomTypeCode: roomType.roomTypeCode,
          dateFrom: range.dateFrom,
          dateTo: range.dateTo,
          count: range.value,
        });
      }
      for (const ratePlan of h.ratePlans.filter((rp) =>
        rp.roomTypeCodes.includes(roomType.roomTypeCode),
      )) {
        for (const range of compress(dates, (date) => pricesOn(h, roomType, ratePlan, date))) {
          rates.push({
            roomTypeCode: roomType.roomTypeCode,
            ratePlanCode: ratePlan.ratePlanCode,
            dateFrom: range.dateFrom,
            dateTo: range.dateTo,
            prices: range.value,
          });
        }
        // Full load resets restrictions to open, no stay limits.
        restrictions.push({
          roomTypeCode: roomType.roomTypeCode,
          ratePlanCode: ratePlan.ratePlanCode,
          dateFrom: from,
          dateTo: to,
          closed: false,
          closedToArrival: false,
          closedToDeparture: false,
          minStay: null,
          maxStay: null,
        });
      }
    }
    return { availability, rates, restrictions };
  }

  /** Split item lists into messages of at most maxItemsPerMessage items. */
  function toMessages(lists) {
    const messages = [];
    let current = { availability: [], rates: [], restrictions: [] };
    let size = 0;
    for (const kind of ['availability', 'rates', 'restrictions']) {
      for (const item of lists[kind]) {
        if (size === maxItemsPerMessage) {
          messages.push(current);
          current = { availability: [], rates: [], restrictions: [] };
          size = 0;
        }
        current[kind].push(item);
        size += 1;
      }
    }
    if (size > 0) messages.push(current);
    return messages;
  }

  async function send(code, lists, { id = messageId(), sentAt = new Date() } = {}) {
    const body = { messageId: id, sentAt: sentAt.toISOString(), ...lists };
    const response = await client.pushAri(code, body);
    const record = {
      propertyCode: code,
      messageId: id,
      status: response.status,
      id: response.body?.id ?? null,
      error: response.status >= 400 ? response.body?.error : undefined,
      at: new Date().toISOString(),
      items: {
        availability: lists.availability?.length ?? 0,
        rates: lists.rates?.length ?? 0,
        restrictions: lists.restrictions?.length ?? 0,
      },
    };
    sentMessages.push(record);
    if (sentMessages.length > 500) sentMessages.shift();
    log('ari message sent', record);
    if (response.status >= 400) {
      throw Object.assign(new Error(`ARI push failed with ${response.status}`), {
        status: 502,
        body: response.body,
      });
    }
    return record;
  }

  /** Poll the message result until it is processed or failed. */
  async function waitFor(id, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const response = await client.message(id);
      if (response.status === 200 && TERMINAL.has(response.body.status)) return response.body;
      if (Date.now() > deadline) {
        throw Object.assign(new Error(`Message ${id} not processed in time`), { status: 504 });
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  async function sendAndWait(code, lists, options) {
    const record = await send(code, lists, options);
    return { ...record, result: await waitFor(record.id) };
  }

  const today = (h) => todayIn(h.timezone);

  return {
    hotels: () => hotels.map((h) => h.propertyCode),

    /** The codes this CM uses for its hotels, room types and rate plans (for the demo UI). */
    catalog: () => hotels.map((h) => publicProduct(h)),

    /** Product sync: property, room types, rate plans. */
    async syncProduct(code) {
      const h = hotel(code);
      const product = publicProduct(h);
      const { propertyCode: _code, ...property } = product.property;
      const steps = [
        ['property', await client.putProperty(code, property)],
        ['roomTypes', await client.putRoomTypes(code, product.roomTypes)],
        ['ratePlans', await client.putRatePlans(code, product.ratePlans)],
      ];
      for (const [step, response] of steps) {
        if (response.status >= 400) {
          throw Object.assign(new Error(`${step} sync failed with ${response.status}`), {
            status: 502,
            body: response.body,
          });
        }
      }
      return Object.fromEntries(steps.map(([step, response]) => [step, response.body]));
    },

    /** Full ARI load from today for `days` days, split into messages. */
    async loadAri(code, { days: loadDays = days, wait = true } = {}) {
      const h = hotel(code);
      const from = today(h);
      const to = addDays(from, loadDays - 1);
      const results = [];
      for (const lists of toMessages(buildAri(h, from, to))) {
        results.push(wait ? await sendAndWait(code, lists) : await send(code, lists));
      }
      return { propertyCode: code, from, to, messages: results };
    },

    /** Product sync and full load for one or all hotels. */
    async syncAll(codes = hotels.map((h) => h.propertyCode)) {
      const results = [];
      for (const code of codes) {
        const product = await this.syncProduct(code);
        results.push({ propertyCode: code, product, ari: await this.loadAri(code) });
      }
      return results;
    },

    /**
     * Change ARI in the "PMS" and push only the change.
     * @param {{ propertyCode: string, roomTypeCode: string, ratePlanCode?: string,
     *   dateFrom: string, dateTo?: string, count?: number,
     *   prices?: Array<{ adults: number, amount: string }>,
     *   restrictions?: object, wait?: boolean }} change
     */
    async update(change) {
      const h = hotel(change.propertyCode);
      const dateTo = change.dateTo ?? change.dateFrom;
      const dates = datesBetween(change.dateFrom, dateTo);
      const lists = { availability: [], rates: [], restrictions: [] };
      const base = {
        roomTypeCode: change.roomTypeCode,
        dateFrom: change.dateFrom,
        dateTo,
      };
      if (change.count !== undefined) {
        for (const date of dates) {
          availabilityOverrides.set(
            `${h.propertyCode}|${change.roomTypeCode}|${date}`,
            change.count,
          );
        }
        lists.availability.push({ ...base, count: change.count });
      }
      if (change.prices) {
        for (const date of dates) {
          for (const price of change.prices) {
            priceOverrides.set(
              `${h.propertyCode}|${change.roomTypeCode}|${change.ratePlanCode}|${date}|${price.adults}`,
              price.amount,
            );
          }
        }
        lists.rates.push({ ...base, ratePlanCode: change.ratePlanCode, prices: change.prices });
      }
      if (change.restrictions) {
        lists.restrictions.push({
          ...base,
          ratePlanCode: change.ratePlanCode,
          ...change.restrictions,
        });
      }
      return change.wait === false
        ? send(h.propertyCode, lists)
        : sendAndWait(h.propertyCode, lists);
    },

    /**
     * One random change like a busy PMS makes: a price change, an availability change or a
     * one-night stop-sell, on a date in the next 90 days of a random hotel.
     */
    async randomUpdate() {
      const pick = (list) => list[Math.floor(Math.random() * list.length)];
      const h = pick(hotels);
      const roomType = pick(h.roomTypes);
      const ratePlan = pick(
        h.ratePlans.filter((rp) => rp.roomTypeCodes.includes(roomType.roomTypeCode)),
      );
      const date = addDays(today(h), 1 + Math.floor(Math.random() * 90));
      const change = {
        propertyCode: h.propertyCode,
        roomTypeCode: roomType.roomTypeCode,
        dateFrom: date,
        wait: false,
      };
      const kind = pick(['price', 'availability', 'stop_sell']);
      if (kind === 'price') {
        const current = pricesOn(h, roomType, ratePlan, date);
        const factor = 0.9 + Math.random() * 0.2;
        change.ratePlanCode = ratePlan.ratePlanCode;
        change.prices = current.map((p) => {
          const cents = Math.round(Number(p.amount) * 100 * factor);
          return {
            adults: p.adults,
            amount: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`,
          };
        });
      } else if (kind === 'availability') {
        change.count = Math.floor(Math.random() * (roomType.sim.inventory + 1));
      } else {
        change.ratePlanCode = ratePlan.ratePlanCode;
        change.restrictions = { closed: true };
      }
      log('random update', {
        kind,
        propertyCode: h.propertyCode,
        roomTypeCode: roomType.roomTypeCode,
        date,
      });
      return this.update(change);
    },

    /** Send availability for dates touched by a booking (sold rooms already applied). */
    async pushAvailability(code, roomTypeCode, dateFrom, dateTo) {
      const h = hotel(code);
      const roomType = h.roomTypes.find((rt) => rt.roomTypeCode === roomTypeCode);
      const lists = { availability: [], rates: [], restrictions: [] };
      for (const range of compress(datesBetween(dateFrom, dateTo), (date) =>
        availabilityOn(h, roomType, date),
      )) {
        lists.availability.push({
          roomTypeCode,
          dateFrom: range.dateFrom,
          dateTo: range.dateTo,
          count: range.value,
        });
      }
      return send(code, lists);
    },

    /** Record sold rooms for a booking (positive) or a cancellation (negative). */
    sell(code, roomTypeCode, nights, rooms) {
      for (const date of nights) {
        const key = `${code}|${roomTypeCode}|${date}`;
        sold.set(key, (sold.get(key) ?? 0) + rooms);
      }
    },

    roomsLeft(code, roomTypeCode, date) {
      const h = hotel(code);
      return availabilityOn(
        h,
        h.roomTypes.find((rt) => rt.roomTypeCode === roomTypeCode),
        date,
      );
    },

    /**
     * Chaos modes against the ARI pipeline. Each returns what was sent and what came back,
     * so the caller can check the Universal API handled it.
     */
    async chaos(mode, options = {}) {
      const { propertyCode = hotels[0].propertyCode, dateOffset = 20 } = options;
      const h = hotel(propertyCode);
      const roomType = h.roomTypes[0];
      const date = addDays(today(h), dateOffset);
      const item = (count) => ({
        availability: [
          { roomTypeCode: roomType.roomTypeCode, dateFrom: date, dateTo: date, count },
        ],
      });

      switch (mode) {
        case 'duplicate': {
          // Same messageId twice: second answer must be 200 with the first result.
          const id = messageId();
          const sentAt = new Date();
          const first = await sendAndWait(propertyCode, item(3), { id, sentAt });
          const again = await client.pushAri(propertyCode, {
            messageId: id,
            sentAt: sentAt.toISOString(),
            ...item(99),
          });
          return { mode, date, first, duplicateStatus: again.status, duplicate: again.body };
        }
        case 'out_of_order': {
          // The newer message arrives first; the older one must not overwrite it.
          const older = new Date(Date.now() - 5000);
          const newer = new Date();
          const newerResult = await sendAndWait(propertyCode, item(6), { sentAt: newer });
          const olderResult = await sendAndWait(propertyCode, item(1), { sentAt: older });
          availabilityOverrides.set(`${propertyCode}|${roomType.roomTypeCode}|${date}`, 6);
          return { mode, date, expectedCount: 6, newer: newerResult, older: olderResult };
        }
        case 'unknown_code': {
          // A code the Universal API was never told about: mapping_error, no retry.
          const bad = await sendAndWait(propertyCode, {
            availability: [{ roomTypeCode: 'NOT-SYNCED', dateFrom: date, dateTo: date, count: 1 }],
          });
          const fixed = await sendAndWait(propertyCode, item(4));
          availabilityOverrides.set(`${propertyCode}|${roomType.roomTypeCode}|${date}`, 4);
          return { mode, date, bad, fixed };
        }
        case 'burst': {
          // N synthetic hotels sync and load at the same time: all must be processed.
          const count = Math.min(Math.max(Number(options.hotels ?? 5), 1), 50);
          const burstDays = Number(options.days ?? 30);
          const template = hotels[0];
          const tag = randomUUID().slice(0, 6).toUpperCase();
          const synthetic = Array.from({ length: count }, (_, i) => ({
            ...template,
            propertyCode: `BURST-${tag}-${i + 1}`,
            name: `Burst Hotel ${tag}-${i + 1}`,
          }));
          for (const extra of synthetic) {
            hotels.push(extra);
            byCode.set(extra.propertyCode, extra);
          }
          const results = await Promise.all(
            synthetic.map(async (extra) => {
              await this.syncProduct(extra.propertyCode);
              return this.loadAri(extra.propertyCode, { days: burstDays });
            }),
          );
          const statuses = results.flatMap((r) => r.messages.map((m) => m.result.status));
          return {
            mode,
            hotels: synthetic.map((x) => x.propertyCode),
            messages: statuses.length,
            statuses,
          };
        }
        case 'concurrent_updates': {
          // Many small concurrent updates to one hotel: all must be applied, none lost.
          const records = await Promise.all(
            Array.from({ length: 20 }, (_, i) =>
              send(propertyCode, {
                availability: [
                  {
                    roomTypeCode: roomType.roomTypeCode,
                    dateFrom: addDays(date, i),
                    dateTo: addDays(date, i),
                    count: i % 5,
                  },
                ],
              }),
            ),
          );
          const results = await Promise.all(records.map((record) => waitFor(record.id)));
          records.forEach((_, i) =>
            availabilityOverrides.set(
              `${propertyCode}|${roomType.roomTypeCode}|${addDays(date, i)}`,
              i % 5,
            ),
          );
          return { mode, date, messages: results.length, statuses: results.map((r) => r.status) };
        }
        default:
          throw Object.assign(new Error(`Unknown chaos mode ${mode}`), { status: 400 });
      }
    },

    waitFor,
    sentMessages: () => [...sentMessages],
    state: () => ({
      hotels: hotels.map((h) => h.propertyCode),
      days,
      overrides: { availability: availabilityOverrides.size, prices: priceOverrides.size },
      recentMessages: sentMessages.slice(-20),
    }),
  };
}
