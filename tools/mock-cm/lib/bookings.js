/**
 * The mock CM's booking desk: receives signed webhooks, answers 2xx at once and acknowledges
 * afterwards, like a real channel manager. Also pulls pending acks as a fallback.
 *
 * Modes (POST /control/mode):
 *   auto    confirm bookings and cancellations (default)
 *   reject  reject bookings and refuse cancellations
 *   manual  store only; ack with POST /control/ack
 *   slow    like auto, after `ackDelayMs`
 *   down    answer every webhook with 503 (to exercise retries)
 *   silent  answer 200 but never ack from webhooks (to exercise the pull fallback)
 */
import { addDays, datesBetween } from './data.js';
import { parseJson } from './http.js';
import { verifySignature } from './signature.js';

const MODES = new Set(['auto', 'reject', 'manual', 'slow', 'down', 'silent']);

/**
 * @param {{ client: ReturnType<typeof import('./client.js').createClient>,
 *   simulator: ReturnType<typeof import('./simulator.js').createSimulator>,
 *   webhookSecret: string, log?: Function, pullIntervalMs?: number }} options
 */
export function createBookingDesk({
  client,
  simulator,
  webhookSecret,
  log = () => {},
  pullIntervalMs = 0,
}) {
  let mode = 'auto';
  let ackDelayMs = 2000;
  let reservationCounter = 1000;
  const seenDeliveries = new Set();
  /** bookingId -> { created, cancelled, status, reservationCode, acks[] } */
  const bookings = new Map();
  const webhooks = [];
  const pending = new Set(); // acks in flight, so stop() can wait for them

  function remember(event) {
    const entry = bookings.get(event.bookingId) ?? {
      bookingId: event.bookingId,
      status: 'new',
      acks: [],
    };
    if (event.event === 'booking.created') entry.created = event;
    if (event.event === 'booking.cancelled') entry.cancelled = event;
    bookings.set(event.bookingId, entry);
    return entry;
  }

  const nightsOf = (event) => datesBetween(event.checkIn, addDays(event.checkOut, -1));

  /** Apply a confirmed booking (or cancellation) to the PMS and push the new availability. */
  async function applyInventory(created, sign) {
    const roomTypeCode = created.rooms[0].roomTypeCode;
    simulator.sell(
      created.propertyCode,
      roomTypeCode,
      nightsOf(created),
      sign * created.rooms.length,
    );
    await simulator.pushAvailability(
      created.propertyCode,
      roomTypeCode,
      created.checkIn,
      addDays(created.checkOut, -1),
    );
  }

  async function sendAck(bookingId, body) {
    const response = await client.ack(bookingId, body);
    const entry = bookings.get(bookingId);
    entry?.acks.push({ ...body, status: response.status, at: new Date().toISOString() });
    if (response.status === 200 && entry) entry.status = response.body.status;
    log('ack sent', { bookingId, type: body.type, result: body.result, status: response.status });
    return response;
  }

  /** Decide and send the ack for one event, according to the mode. */
  async function handle(event, { fromPull = false } = {}) {
    const entry = remember(event);
    if (mode === 'manual' || (mode === 'silent' && !fromPull)) return;
    if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, ackDelayMs));
    const reject = mode === 'reject';

    if (event.event === 'booking.created') {
      if (entry.acks.some((a) => a.type === 'create' && a.status === 200)) return;
      if (reject) {
        await sendAck(event.bookingId, {
          type: 'create',
          result: 'rejected',
          reason: 'No rooms left (mock-cm reject mode)',
        });
        return;
      }
      const reservationCode = `MCM-${++reservationCounter}`;
      entry.reservationCode = reservationCode;
      const response = await sendAck(event.bookingId, {
        type: 'create',
        result: 'confirmed',
        reservationCode,
      });
      if (response.status === 200) await applyInventory(event, 1);
    } else if (event.event === 'booking.cancelled') {
      if (entry.acks.some((a) => a.type === 'cancel' && a.status === 200)) return;
      if (reject) {
        await sendAck(event.bookingId, {
          type: 'cancel',
          result: 'rejected',
          reason: 'Too late to cancel (mock-cm reject mode)',
        });
        return;
      }
      const response = await sendAck(event.bookingId, { type: 'cancel', result: 'confirmed' });
      if (response.status === 200 && entry.created) await applyInventory(entry.created, -1);
    }
  }

  function inBackground(work) {
    const task = work()
      .catch((err) => log('booking handling failed', { error: err.message }))
      .finally(() => pending.delete(task));
    pending.add(task);
  }

  /** Pull fallback: everything still waiting for this CM's ack. */
  async function pullOnce() {
    let cursor;
    let handled = 0;
    do {
      const response = await client.pendingBookings(cursor);
      if (response.status !== 200) throw new Error(`pull failed with ${response.status}`);
      for (const event of response.body.data) {
        await handle(event, { fromPull: true });
        handled += 1;
      }
      cursor = response.body.nextCursor;
    } while (cursor);
    return handled;
  }

  const timer =
    pullIntervalMs > 0 ? setInterval(() => inBackground(pullOnce), pullIntervalMs) : null;

  const routes = {
    'POST /webhooks': async (req, raw) => {
      const event = req.headers['x-ua-event'];
      const deliveryId = req.headers['x-ua-delivery-id'];
      if (mode === 'down') return [503, { error: 'mock-cm is down' }];
      const check = verifySignature(webhookSecret, req.headers['x-ua-signature'], raw);
      if (!check.ok) {
        log('webhook refused', { event, deliveryId, reason: check.reason });
        return [401, { error: check.reason }];
      }
      webhooks.push({ event, deliveryId, at: new Date().toISOString() });
      if (seenDeliveries.has(deliveryId)) return [200, { duplicate: true }];
      seenDeliveries.add(deliveryId);

      const body = parseJson(raw);
      if (event === 'resync.requested') {
        inBackground(async () => {
          await simulator.syncProduct(body.propertyCode);
          await simulator.loadAri(body.propertyCode, { wait: false });
        });
      } else {
        inBackground(() => handle(body));
      }
      return [200, { received: true }];
    },
    'GET /bookings': async () => [
      200,
      { mode, bookings: [...bookings.values()], webhooks: webhooks.slice(-50) },
    ],
    'POST /control/mode': async (_req, raw) => {
      const input = parseJson(raw);
      if (!MODES.has(input.mode))
        return [400, { error: `mode must be one of ${[...MODES].join(', ')}` }];
      mode = input.mode;
      if (input.ackDelayMs !== undefined) ackDelayMs = Number(input.ackDelayMs);
      return [200, { mode, ackDelayMs }];
    },
    'POST /control/ack': async (_req, raw) => {
      const { bookingId, type = 'create', result, reason, reservationCode } = parseJson(raw);
      const response = await sendAck(bookingId, {
        type,
        result: result === 'confirm' ? 'confirmed' : result === 'reject' ? 'rejected' : result,
        ...(reason ? { reason } : {}),
        ...((result === 'confirm' || result === 'confirmed') && type === 'create'
          ? { reservationCode: reservationCode ?? `MCM-${++reservationCounter}` }
          : {}),
      });
      return [response.status, response.body];
    },
    'POST /control/pull': async () => [200, { handled: await pullOnce() }],
  };

  return {
    routes,
    pullOnce,
    setMode: (next, delay) => {
      mode = next;
      if (delay !== undefined) ackDelayMs = delay;
    },
    booking: (id) => bookings.get(id),
    webhooks: () => [...webhooks],
    async idle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}
