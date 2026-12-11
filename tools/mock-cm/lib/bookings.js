/**
 * The mock CM's booking desk: receives signed webhooks, answers 2xx at once and acknowledges
 * afterwards over the Provider API, like a real channel manager.
 *
 * Ack mode (env MOCK_CM_ACK_MODE / MOCK_CM_ACK_DELAY_MS, or PUT /control/ack-mode):
 *   confirm  confirm bookings and cancellations (default)
 *   reject   reject bookings and refuse cancellations
 *   never    store only; ack by hand with POST /control/ack
 * A booking's specialRequests can override it: [sim:reject], [sim:never], [sim:delay=5000].
 *
 * Chaos: webhook_down (answer 503 to every webhook), webhook_up, pull (read the pending
 * bookings through the Provider API and ack them).
 */
import { addDays, datesBetween } from './data.js';
import { parseJson } from './http.js';
import { verifySignature } from './signature.js';

export const ACK_MODES = ['confirm', 'reject', 'never'];

/**
 * How to answer one booking: the desk's mode, unless the booking's special requests say
 * otherwise.
 * @param {string | null | undefined} specialRequests
 * @param {{ mode: string, delayMs: number }} defaults
 */
export function ackPlan(specialRequests, defaults) {
  const text = specialRequests ?? '';
  let { mode, delayMs } = defaults;
  if (text.includes('[sim:reject]')) mode = 'reject';
  if (text.includes('[sim:never]')) mode = 'never';
  const delay = text.match(/\[sim:delay=(\d{1,6})\]/);
  if (delay) delayMs = Number(delay[1]);
  return { mode, delayMs };
}

/**
 * @param {{ client: ReturnType<typeof import('./client.js').createClient>,
 *   simulator: ReturnType<typeof import('./simulator.js').createSimulator>,
 *   webhookSecret: string, log?: Function, ackMode?: string, ackDelayMs?: number,
 *   pullIntervalMs?: number }} options
 */
export function createBookingDesk({
  client,
  simulator,
  webhookSecret,
  log = () => {},
  ackMode = 'confirm',
  ackDelayMs = 0,
  pullIntervalMs = 0,
}) {
  if (!ACK_MODES.includes(ackMode)) {
    throw new Error(`ack mode must be one of ${ACK_MODES.join(', ')}`);
  }
  const defaults = { mode: ackMode, delayMs: ackDelayMs };
  let webhookDown = false;
  let reservationCounter = 1000;
  const seenDeliveries = new Set();
  /** bookingId -> { bookingId, created, cancelled, status, reservationCode, acks[] } */
  const bookings = new Map();
  const webhooks = [];
  const pending = new Set(); // acks in flight, so idle() can wait for them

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

  const acked = (entry, type) => entry.acks.some((a) => a.type === type && a.status === 200);

  /** Decide and send the ack for one booking event. */
  async function handle(event) {
    const entry = remember(event);
    const plan = ackPlan((entry.created ?? event).specialRequests, defaults);
    if (plan.mode === 'never') return;
    if (plan.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
    const reject = plan.mode === 'reject';

    if (event.event === 'booking.created') {
      if (acked(entry, 'create')) return;
      if (reject) {
        await sendAck(event.bookingId, {
          type: 'create',
          result: 'rejected',
          reason: 'No rooms left (mock-cm)',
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
      if (acked(entry, 'cancel')) return;
      if (reject) {
        await sendAck(event.bookingId, {
          type: 'cancel',
          result: 'rejected',
          reason: 'Too late to cancel (mock-cm)',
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

  /** Pull fallback: read everything still waiting for this CM's ack, and ack it. */
  async function pullOnce() {
    let cursor;
    let handled = 0;
    do {
      const response = await client.pendingBookings(cursor);
      if (response.status !== 200) throw new Error(`pull failed with ${response.status}`);
      for (const event of response.body.data) {
        await handle(event);
        handled += 1;
      }
      cursor = response.body.nextCursor;
    } while (cursor);
    log('pull done', { handled });
    return handled;
  }

  const timer =
    pullIntervalMs > 0 ? setInterval(() => inBackground(pullOnce), pullIntervalMs) : null;

  const chaos = {
    webhook_down: async () => {
      webhookDown = true;
      return { webhookDown };
    },
    webhook_up: async () => {
      webhookDown = false;
      return { webhookDown };
    },
    pull: async () => ({ handled: await pullOnce() }),
  };

  const routes = {
    'POST /webhooks': async (req, raw) => {
      const event = req.headers['x-ua-event'];
      const deliveryId = req.headers['x-ua-delivery-id'];
      if (webhookDown) return [503, { error: 'mock-cm webhook endpoint is down' }];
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
    'GET /control/bookings': async () => [
      200,
      {
        ackMode: defaults,
        webhookDown,
        bookings: [...bookings.values()],
        webhooks: webhooks.slice(-50),
      },
    ],
    'PUT /control/ack-mode': async (_req, raw) => {
      const input = parseJson(raw);
      if (!ACK_MODES.includes(input.mode)) {
        return [400, { error: `mode must be one of ${ACK_MODES.join(', ')}` }];
      }
      defaults.mode = input.mode;
      if (input.delayMs !== undefined) defaults.delayMs = Math.max(0, Number(input.delayMs) || 0);
      return [200, defaults];
    },
    'POST /control/ack': async (_req, raw) => {
      const { bookingId, type = 'create', result, reason, reservationCode } = parseJson(raw);
      const confirmed = result === 'confirm' || result === 'confirmed';
      const response = await sendAck(bookingId, {
        type,
        result: confirmed ? 'confirmed' : 'rejected',
        ...(reason ? { reason } : {}),
        ...(confirmed && type === 'create'
          ? { reservationCode: reservationCode ?? `MCM-${++reservationCounter}` }
          : {}),
      });
      return [response.status, response.body];
    },
  };

  return {
    routes,
    chaos,
    pullOnce,
    setAckMode(mode, delayMs) {
      if (!ACK_MODES.includes(mode)) throw new Error(`unknown ack mode ${mode}`);
      defaults.mode = mode;
      if (delayMs !== undefined) defaults.delayMs = delayMs;
    },
    setWebhookDown: (down) => {
      webhookDown = down;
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
