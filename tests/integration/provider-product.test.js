import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/shared/db.js';
import { newId } from '../../src/shared/ids.js';
import { resetDatabase } from './helpers.js';
import { HOTEL, RATE_PLANS, ROOM_TYPES, createProviderWithKey, syncProduct } from './fixtures.js';

const app = createApp();
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

let cmX;
let cmY;

beforeAll(async () => {
  await resetDatabase();
  cmX = await createProviderWithKey({ name: 'CM X' });
  cmY = await createProviderWithKey({ name: 'CM Y' });
});

describe('C01 product sync', () => {
  it('maps hotel, room types and rate plans with 200 on each call', async () => {
    const { property, roomTypes, ratePlans } = await syncProduct(app, cmX.apiKey, 'HOTEL-A-TBS');

    expect(property.status).toBe(200);
    expect(property.body).toEqual({
      propertyId: expect.stringMatching(/^prop_/),
      propertyCode: 'HOTEL-A-TBS',
      propertyStatus: 'pending',
      connectionStatus: 'active',
    });

    expect(roomTypes.status).toBe(200);
    expect(roomTypes.body.propertyId).toBe(property.body.propertyId);
    expect(roomTypes.body.roomTypes.map((rt) => rt.roomTypeCode)).toEqual(['FAM', 'STD-DBL']);
    expect(roomTypes.body.roomTypes.every((rt) => /^rt_/.test(rt.roomTypeId))).toBe(true);

    expect(ratePlans.status).toBe(200);
    const flex = ratePlans.body.ratePlans.find((rp) => rp.ratePlanCode === 'BB-FLEX');
    expect(flex).toMatchObject({
      ratePlanId: expect.stringMatching(/^rp_/),
      mealPlan: 'BB',
      roomTypeCodes: ['FAM', 'STD-DBL'],
      status: 'active',
      cancellationPolicy: RATE_PLANS[0].cancellationPolicy,
    });

    const refs = await prisma.externalRef.count();
    expect(refs).toBe(4);
  });

  it('updates in place on a repeated PUT, keeping the same ids', async () => {
    const first = await syncProduct(app, cmX.apiKey, 'HOTEL-REPEAT');
    const second = await syncProduct(app, cmX.apiKey, 'HOTEL-REPEAT', {
      hotel: { name: 'Renamed Hotel' },
    });
    expect(second.property.body.propertyId).toBe(first.property.body.propertyId);
    expect(second.roomTypes.body.roomTypes.map((rt) => rt.roomTypeId)).toEqual(
      first.roomTypes.body.roomTypes.map((rt) => rt.roomTypeId),
    );
    const stored = await prisma.property.findUnique({
      where: { id: first.property.body.propertyId },
    });
    expect(stored.name).toBe('Renamed Hotel');
  });

  it('deactivates room types missing from the full list and reactivates returning ones', async () => {
    const code = 'HOTEL-LIST';
    await syncProduct(app, cmX.apiKey, code);
    const shrink = await request(app)
      .put(`/v1/provider/properties/${code}/room-types`)
      .set(bearer(cmX.apiKey))
      .send({ roomTypes: [ROOM_TYPES[0]] });
    expect(shrink.status).toBe(200);
    const statuses = Object.fromEntries(
      shrink.body.roomTypes.map((rt) => [rt.roomTypeCode, rt.status]),
    );
    expect(statuses).toEqual({ 'STD-DBL': 'active', FAM: 'inactive' });

    const restore = await request(app)
      .put(`/v1/provider/properties/${code}/room-types`)
      .set(bearer(cmX.apiKey))
      .send({ roomTypes: ROOM_TYPES });
    expect(restore.body.roomTypes.every((rt) => rt.status === 'active')).toBe(true);
    // Never deleted: the same id comes back.
    expect(restore.body.roomTypes.find((rt) => rt.roomTypeCode === 'FAM').roomTypeId).toBe(
      shrink.body.roomTypes.find((rt) => rt.roomTypeCode === 'FAM').roomTypeId,
    );
  });

  it('refuses rate plans that reference unknown room type codes with 422 mapping_error', async () => {
    const code = 'HOTEL-MAPERR';
    await syncProduct(app, cmX.apiKey, code);
    const res = await request(app)
      .put(`/v1/provider/properties/${code}/rate-plans`)
      .set(bearer(cmX.apiKey))
      .send({ ratePlans: [{ ...RATE_PLANS[0], roomTypeCodes: ['STD-DBL', 'NOPE', 'GHOST'] }] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('mapping_error');
    expect(res.body.error.details.unknownRoomTypeCodes).toEqual(['GHOST', 'NOPE']);
  });

  it('validates bodies against the contract and the business rules', async () => {
    const badZone = await request(app)
      .put('/v1/provider/properties/HOTEL-BAD')
      .set(bearer(cmX.apiKey))
      .send({ ...HOTEL, timezone: 'Mars/Olympus' });
    expect(badZone.status).toBe(400);
    expect(badZone.body.error.details.fields[0].path).toBe('body.timezone');

    const badContract = await request(app)
      .put('/v1/provider/properties/HOTEL-BAD')
      .set(bearer(cmX.apiKey))
      .send({ ...HOTEL, currency: 'usd', extra: true });
    expect(badContract.status).toBe(400);
    expect(badContract.body.error.code).toBe('validation_error');
    expect(badContract.body.error.details.fields.length).toBeGreaterThanOrEqual(2);

    await syncProduct(app, cmX.apiKey, 'HOTEL-DUP');
    const duplicate = await request(app)
      .put('/v1/provider/properties/HOTEL-DUP/room-types')
      .set(bearer(cmX.apiKey))
      .send({ roomTypes: [ROOM_TYPES[0], ROOM_TYPES[0]] });
    expect(duplicate.status).toBe(400);

    const occupancy = await request(app)
      .put('/v1/provider/properties/HOTEL-DUP/room-types')
      .set(bearer(cmX.apiKey))
      .send({ roomTypes: [{ ...ROOM_TYPES[0], maxAdults: 4, maxOccupancy: 3 }] });
    expect(occupancy.status).toBe(400);
  });

  it('refuses room types for a hotel that was never sent', async () => {
    const res = await request(app)
      .put('/v1/provider/properties/NEVER-SENT/room-types')
      .set(bearer(cmX.apiKey))
      .send({ roomTypes: ROOM_TYPES });
    expect(res.status).toBe(404);
  });
});

describe('connection lifecycle', () => {
  it('reports status, disconnects on DELETE and reconnects on the next PUT (data kept)', async () => {
    const code = 'HOTEL-ONOFF';
    const { property } = await syncProduct(app, cmX.apiKey, code);
    const status = await request(app)
      .get(`/v1/provider/properties/${code}/status`)
      .set(bearer(cmX.apiKey));
    expect(status.body).toEqual({
      propertyId: property.body.propertyId,
      propertyStatus: 'pending',
      connectionStatus: 'active',
      horizonDate: null,
      lastMessageAt: null,
    });

    const off = await request(app)
      .delete(`/v1/provider/properties/${code}`)
      .set(bearer(cmX.apiKey));
    expect(off.status).toBe(200);
    expect(off.body.connectionStatus).toBe('disconnected');
    // Repeating is harmless.
    const again = await request(app)
      .delete(`/v1/provider/properties/${code}`)
      .set(bearer(cmX.apiKey));
    expect(again.body.connectionStatus).toBe('disconnected');
    expect(await prisma.roomType.count({ where: { propertyId: property.body.propertyId } })).toBe(
      2,
    );

    const on = await request(app)
      .put(`/v1/provider/properties/${code}`)
      .set(bearer(cmX.apiKey))
      .send(HOTEL);
    expect(on.body).toMatchObject({
      propertyId: property.body.propertyId,
      connectionStatus: 'active',
    });
  });

  it('refuses to reactivate when another CM holds an active connection to the property (D12)', async () => {
    const code = 'HOTEL-MOVED';
    const { property } = await syncProduct(app, cmX.apiKey, code);
    await request(app).delete(`/v1/provider/properties/${code}`).set(bearer(cmX.apiKey));
    // The hotel moved to CM Y (staff linked it); CM X must not take it back.
    await prisma.connection.create({
      data: {
        id: newId('conn'),
        propertyId: property.body.propertyId,
        providerId: cmY.provider.id,
        propertyCode: 'Y-CODE',
        status: 'active',
      },
    });
    const res = await request(app)
      .put(`/v1/provider/properties/${code}`)
      .set(bearer(cmX.apiKey))
      .send(HOTEL);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('invalid_state');
  });

  it('enforces one active connection per property in the database', async () => {
    const { property } = await syncProduct(app, cmX.apiKey, 'HOTEL-DB-GUARD');
    await expect(
      prisma.connection.create({
        data: {
          id: newId('conn'),
          propertyId: property.body.propertyId,
          providerId: cmY.provider.id,
          propertyCode: 'Y-GUARD',
          status: 'active',
        },
      }),
    ).rejects.toThrow();
  });
});

describe('tenant isolation between CMs', () => {
  it('lets CM Y neither read nor write CM X hotels (404)', async () => {
    const code = 'HOTEL-OF-X';
    await syncProduct(app, cmX.apiKey, code);
    const y = bearer(cmY.apiKey);

    const calls = [
      request(app).get(`/v1/provider/properties/${code}/status`).set(y),
      request(app)
        .put(`/v1/provider/properties/${code}/room-types`)
        .set(y)
        .send({ roomTypes: ROOM_TYPES }),
      request(app)
        .put(`/v1/provider/properties/${code}/rate-plans`)
        .set(y)
        .send({ ratePlans: RATE_PLANS }),
      request(app).delete(`/v1/provider/properties/${code}`).set(y),
    ];
    for (const call of calls) {
      const res = await call;
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    }

    // X's hotel is untouched.
    const status = await request(app)
      .get(`/v1/provider/properties/${code}/status`)
      .set(bearer(cmX.apiKey));
    expect(status.body.connectionStatus).toBe('active');
  });

  it('gives each CM its own code namespace', async () => {
    const x = await syncProduct(app, cmX.apiKey, 'SAME-CODE');
    const y = await syncProduct(app, cmY.apiKey, 'SAME-CODE');
    expect(y.property.status).toBe(200);
    expect(y.property.body.propertyId).not.toBe(x.property.body.propertyId);
  });
});
