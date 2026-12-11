import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/shared/db.js';
import { getQueue, QUEUE_NAMES } from '../../src/shared/queue.js';
import { addDays, todayIn } from '../../src/shared/dates.js';
import * as sync from '../../src/modules/sync/index.js';
import { resetDatabase } from './helpers.js';
import { createProviderWithKey, createStaff, syncProduct } from './fixtures.js';

const app = createApp();
const CODE = 'HOTEL-ARI';
let cm;
let other;
let staffAuth;
let ids;
let messageCounter = 0;

const day = (offset) => addDays(todayIn('Asia/Tbilisi'), offset);
const nextMessageId = () => `msg-${process.pid}-${++messageCounter}`;

function push(body, key = cm.apiKey, code = CODE) {
  return request(app)
    .post(`/v1/provider/properties/${code}/ari`)
    .set({ Authorization: `Bearer ${key}` })
    .send({ messageId: nextMessageId(), sentAt: new Date().toISOString(), ...body });
}

/** Push and process synchronously (no worker runs in integration tests). */
async function pushAndProcess(body) {
  const res = await push(body);
  expect(res.status).toBe(202);
  await sync.processMessage(res.body.id);
  return prisma.inboundMessage.findUnique({ where: { id: res.body.id } });
}

async function availabilityOn(date, roomTypeId = ids.std) {
  const rows = await prisma.$queryRaw`
    SELECT count FROM availability WHERE room_type_id = ${roomTypeId} AND date = ${date}::date`;
  return rows[0]?.count ?? null;
}

async function rateOn(date, adults = 2, ratePlanId = ids.flex) {
  const rows = await prisma.$queryRaw`
    SELECT amount::text AS amount FROM rates
    WHERE room_type_id = ${ids.std} AND rate_plan_id = ${ratePlanId}
      AND date = ${date}::date AND adults = ${adults}`;
  return rows[0]?.amount ?? null;
}

async function restrictionOn(date) {
  const rows = await prisma.$queryRaw`
    SELECT closed, closed_to_arrival AS cta, closed_to_departure AS ctd,
           min_stay AS "minStay", max_stay AS "maxStay"
    FROM restrictions WHERE room_type_id = ${ids.std} AND rate_plan_id = ${ids.flex}
      AND date = ${date}::date`;
  return rows[0] ?? null;
}

beforeAll(async () => {
  await resetDatabase();
  await getQueue(QUEUE_NAMES.ari).obliterate({ force: true });
  cm = await createProviderWithKey();
  other = await createProviderWithKey();
  const staff = await createStaff(app);
  staffAuth = { Authorization: `Bearer ${staff.token}` };
  const synced = await syncProduct(app, cm.apiKey, CODE);
  const rt = Object.fromEntries(synced.roomTypes.body.roomTypes.map((r) => [r.roomTypeCode, r]));
  const rp = Object.fromEntries(synced.ratePlans.body.ratePlans.map((r) => [r.ratePlanCode, r]));
  ids = {
    property: synced.property.body.propertyId,
    std: rt['STD-DBL'].roomTypeId,
    fam: rt.FAM.roomTypeId,
    flex: rp['BB-FLEX'].ratePlanId,
  };
});

describe('receive', () => {
  it('stores and queues a message, answering 202', async () => {
    const res = await push({ availability: [] });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      id: expect.stringMatching(/^msg_/),
      messageId: expect.any(String),
      status: 'received',
    });
    const job = await getQueue(QUEUE_NAMES.ari).getJob(res.body.id);
    expect(job?.data).toEqual({ inboundMessageId: res.body.id });
  });

  it('answers 404 for a property code of another CM', async () => {
    const res = await push({ availability: [] }, other.apiKey);
    expect(res.status).toBe(404);
  });

  it('refuses reversed or too long ranges and sentAt in the future', async () => {
    const reversed = await push({
      availability: [{ roomTypeCode: 'STD-DBL', dateFrom: day(5), dateTo: day(4), count: 1 }],
    });
    expect(reversed.status).toBe(400);
    expect(reversed.body.error.details.fields[0].path).toBe('body.availability.0');

    const tooLong = await push({
      availability: [{ roomTypeCode: 'STD-DBL', dateFrom: day(0), dateTo: day(800), count: 1 }],
    });
    expect(tooLong.status).toBe(400);

    const future = await push({
      sentAt: new Date(Date.now() + 3600_000).toISOString(),
      availability: [],
    });
    expect(future.status).toBe(400);
  });

  it('refuses more than 5,000 items and bodies over 5 MB', async () => {
    const item = { roomTypeCode: 'STD-DBL', dateFrom: day(1), dateTo: day(1), count: 1 };
    const tooMany = await push({
      availability: Array(3000).fill(item),
      restrictions: Array(2001).fill({
        roomTypeCode: 'STD-DBL',
        ratePlanCode: 'BB-FLEX',
        dateFrom: day(1),
        dateTo: day(1),
      }),
    });
    expect(tooMany.status).toBe(400);

    const huge = await push({ availability: [], padding: 'x'.repeat(5.5 * 1024 * 1024) });
    expect(huge.status).toBe(413);
    expect(huge.body.error.code).toBe('payload_too_large');
  });

  it('applies the 256 KB limit to other provider endpoints', async () => {
    const res = await request(app)
      .put(`/v1/provider/properties/${CODE}`)
      .set({ Authorization: `Bearer ${cm.apiKey}` })
      .send({ name: 'x'.repeat(300 * 1024) });
    expect(res.status).toBe(413);
  });
});

describe('process', () => {
  it('C02 applies a range load, counts rows and sets the horizon', async () => {
    const message = await pushAndProcess({
      availability: [
        { roomTypeCode: 'STD-DBL', dateFrom: day(0), dateTo: day(364), count: 5 },
        { roomTypeCode: 'FAM', dateFrom: day(0), dateTo: day(364), count: 2 },
      ],
      rates: [
        {
          roomTypeCode: 'STD-DBL',
          ratePlanCode: 'BB-FLEX',
          dateFrom: day(0),
          dateTo: day(364),
          prices: [
            { adults: 1, amount: '70.00' },
            { adults: 2, amount: '80.00' },
          ],
        },
      ],
    });
    expect(message.status).toBe('processed');
    expect(message.appliedCount).toBe(365 * 2 + 365 * 2);
    expect(message.skippedCount).toBe(0);

    const status = await request(app)
      .get(`/v1/provider/properties/${CODE}/status`)
      .set({ Authorization: `Bearer ${cm.apiKey}` });
    expect(status.body.horizonDate).toBe(day(364));
    expect(status.body.lastMessageAt).not.toBe(null);

    const result = await request(app)
      .get(`/v1/provider/messages/${message.id}`)
      .set({ Authorization: `Bearer ${cm.apiKey}` });
    expect(result.body).toMatchObject({
      id: message.id,
      propertyCode: CODE,
      status: 'processed',
      appliedCount: 1460,
      skippedCount: 0,
      error: null,
    });
  });

  it('C03 changes a price on one date only', async () => {
    await pushAndProcess({
      rates: [
        {
          roomTypeCode: 'STD-DBL',
          ratePlanCode: 'BB-FLEX',
          dateFrom: day(30),
          dateTo: day(30),
          prices: [{ adults: 2, amount: '95.00' }],
        },
      ],
    });
    expect(await rateOn(day(30))).toBe('95.00');
    expect(await rateOn(day(29))).toBe('80.00');
    expect(await rateOn(day(31))).toBe('80.00');
    expect(await rateOn(day(30), 1)).toBe('70.00');
  });

  it('C04 stores availability changes including 0', async () => {
    await pushAndProcess({
      availability: [{ roomTypeCode: 'STD-DBL', dateFrom: day(40), dateTo: day(41), count: 0 }],
    });
    expect(await availabilityOn(day(40))).toBe(0);
    expect(await availabilityOn(day(42))).toBe(5);
  });

  it('C05/C06 keep omitted restriction fields and clear maxStay on explicit null', async () => {
    await pushAndProcess({
      restrictions: [
        {
          roomTypeCode: 'STD-DBL',
          ratePlanCode: 'BB-FLEX',
          dateFrom: day(50),
          dateTo: day(52),
          minStay: 2,
          maxStay: 7,
        },
      ],
    });
    await pushAndProcess({
      restrictions: [
        {
          roomTypeCode: 'STD-DBL',
          ratePlanCode: 'BB-FLEX',
          dateFrom: day(51),
          dateTo: day(51),
          closed: true,
          closedToArrival: true,
          maxStay: null,
        },
      ],
    });
    expect(await restrictionOn(day(50))).toEqual({
      closed: false,
      cta: false,
      ctd: false,
      minStay: 2,
      maxStay: 7,
    });
    expect(await restrictionOn(day(51))).toEqual({
      closed: true,
      cta: true,
      ctd: false,
      minStay: 2,
      maxStay: null,
    });

    // Reopen: only "closed" changes.
    await pushAndProcess({
      restrictions: [
        {
          roomTypeCode: 'STD-DBL',
          ratePlanCode: 'BB-FLEX',
          dateFrom: day(51),
          dateTo: day(51),
          closed: false,
        },
      ],
    });
    expect(await restrictionOn(day(51))).toMatchObject({ closed: false, cta: true, minStay: 2 });
  });

  it('C07 applies a repeated messageId once and returns the first result', async () => {
    const body = {
      messageId: nextMessageId(),
      sentAt: new Date().toISOString(),
      availability: [{ roomTypeCode: 'STD-DBL', dateFrom: day(60), dateTo: day(60), count: 3 }],
    };
    const first = await request(app)
      .post(`/v1/provider/properties/${CODE}/ari`)
      .set({ Authorization: `Bearer ${cm.apiKey}` })
      .send(body);
    expect(first.status).toBe(202);
    await sync.processMessage(first.body.id);

    const second = await request(app)
      .post(`/v1/provider/properties/${CODE}/ari`)
      .set({ Authorization: `Bearer ${cm.apiKey}` })
      .send({ ...body, availability: [{ ...body.availability[0], count: 99 }] });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      id: first.body.id,
      status: 'processed',
      appliedCount: 1,
    });
    expect(await availabilityOn(day(60))).toBe(3);
    expect(await prisma.inboundMessage.count({ where: { messageId: body.messageId } })).toBe(1);
  });

  it('C08 skips rows from an older message that arrives after a newer one', async () => {
    // Both later than every earlier message (so day 73 applies), and ordered between them.
    const newer = new Date(Date.now() + 2000).toISOString();
    const older = new Date(Date.now() + 1000).toISOString();
    const item = { roomTypeCode: 'STD-DBL', dateFrom: day(70), dateTo: day(72) };
    const first = await pushAndProcess({ sentAt: newer, availability: [{ ...item, count: 7 }] });
    expect(first.appliedCount).toBe(3);

    const late = await pushAndProcess({
      sentAt: older,
      availability: [{ ...item, dateTo: day(73), count: 1 }],
    });
    expect(late.status).toBe('processed');
    expect(late.appliedCount).toBe(1); // only day 73 had no newer data
    expect(late.skippedCount).toBe(3);
    expect(await availabilityOn(day(70))).toBe(7);
    expect(await availabilityOn(day(73))).toBe(1);
  });

  it('C09 fails unknown codes with mapping_error, without retry, and a corrected resend succeeds', async () => {
    const bad = await pushAndProcess({
      availability: [{ roomTypeCode: 'GHOST', dateFrom: day(80), dateTo: day(80), count: 1 }],
      rates: [
        {
          roomTypeCode: 'STD-DBL',
          ratePlanCode: 'NOPE',
          dateFrom: day(80),
          dateTo: day(80),
          prices: [{ adults: 2, amount: '1.00' }],
        },
      ],
    });
    expect(bad.status).toBe('failed');
    expect(bad.error).toEqual({
      code: 'mapping_error',
      message: expect.any(String),
      details: { unknownRoomTypeCodes: ['GHOST'], unknownRatePlanCodes: ['NOPE'] },
    });
    expect(bad.attempts).toBe(1);
    // Nothing from the failed message was written.
    expect(await rateOn(day(80))).toBe('80.00');

    const fixed = await pushAndProcess({
      availability: [{ roomTypeCode: 'STD-DBL', dateFrom: day(80), dateTo: day(80), count: 1 }],
    });
    expect(fixed.status).toBe('processed');
    expect(await availabilityOn(day(80))).toBe(1);
  });

  it('processes a message only once even if run twice', async () => {
    const res = await push({
      availability: [{ roomTypeCode: 'STD-DBL', dateFrom: day(90), dateTo: day(90), count: 2 }],
    });
    expect(await sync.processMessage(res.body.id)).toBe('processed');
    expect(await sync.processMessage(res.body.id)).toBe('skipped');
  });

  it('marks a message failed after the last attempt of a transient error', async () => {
    const res = await push({ availability: [] });
    // Corrupt the payload to force an unexpected (non-domain) error.
    await prisma.inboundMessage.update({
      where: { id: res.body.id },
      data: { payload: { availability: null, rates: [], restrictions: [] } },
    });
    await expect(
      sync.processMessage(res.body.id, { attempt: 1, maxAttempts: 2 }),
    ).rejects.toThrow();
    expect((await prisma.inboundMessage.findUnique({ where: { id: res.body.id } })).status).toBe(
      'processing',
    );
    await expect(
      sync.processMessage(res.body.id, { attempt: 2, maxAttempts: 2 }),
    ).rejects.toThrow();
    const failed = await prisma.inboundMessage.findUnique({ where: { id: res.body.id } });
    expect(failed.status).toBe('failed');
    expect(failed.error.code).toBe('internal_error');
  });
});

describe('sweeper and admin', () => {
  it('re-queues messages still received after the grace period', async () => {
    const res = await push({ availability: [] });
    const queue = getQueue(QUEUE_NAMES.ari);
    await (await queue.getJob(res.body.id)).remove();
    await prisma.inboundMessage.update({
      where: { id: res.body.id },
      data: { receivedAt: new Date(Date.now() - 120_000) },
    });
    expect(await sync.sweepPendingMessages()).toBeGreaterThanOrEqual(1);
    expect(await queue.getJob(res.body.id)).toBeTruthy();
  });

  it('lists the sync log, shows connection details and retries failed messages', async () => {
    const failed = await request(app).get('/v1/admin/messages?status=failed').set(staffAuth);
    expect(failed.status).toBe(200);
    expect(failed.body.data.length).toBeGreaterThanOrEqual(2);
    expect(failed.body.data.every((m) => m.status === 'failed')).toBe(true);

    const mappingFailure = failed.body.data.find((m) => m.error?.code === 'mapping_error');
    const notFailed = await request(app)
      .get('/v1/admin/messages?status=processed&limit=1')
      .set(staffAuth);
    const conflict = await request(app)
      .post(`/v1/admin/messages/${notFailed.body.data[0].id}/retry`)
      .set(staffAuth);
    expect(conflict.status).toBe(409);

    const retried = await request(app)
      .post(`/v1/admin/messages/${mappingFailure.id}/retry`)
      .set(staffAuth);
    expect(retried.status).toBe(202);
    expect(retried.body.status).toBe('received');
    // Still unknown codes: it fails again the same way.
    expect(await sync.processMessage(mappingFailure.id)).toBe('failed');

    const connections = await prisma.connection.findMany({ where: { propertyCode: CODE } });
    const details = await request(app)
      .get(`/v1/admin/connections/${connections[0].id}`)
      .set(staffAuth);
    expect(details.status).toBe(200);
    expect(details.body.horizonDate).toBe(day(364));
    expect(details.body.mappings).toHaveLength(4);
    expect(details.body.messageCounts.failed).toBeGreaterThanOrEqual(2);
    expect(details.body.messageCounts.processed).toBeGreaterThan(5);
  });

  it('hides another CM message (404)', async () => {
    const res = await push({ availability: [] });
    const peek = await request(app)
      .get(`/v1/provider/messages/${res.body.id}`)
      .set({ Authorization: `Bearer ${other.apiKey}` });
    expect(peek.status).toBe(404);
  });
});
