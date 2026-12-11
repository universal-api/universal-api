import request from 'supertest';
import * as access from '../../src/modules/access/index.js';
import * as mapping from '../../src/modules/mapping/index.js';
import * as partners from '../../src/modules/partners/index.js';

let counter = 0;
const unique = (prefix) => `${prefix}-${process.pid}-${++counter}`;

export const ACTOR = 'test:fixtures';
export const PASSWORD = 'correct-horse-battery-staple';

/** A staff user and a fresh token. */
export async function createStaff(app, role = 'admin') {
  const email = `${unique(role)}@staff.example`;
  await access.ensureStaffUser({ email, password: PASSWORD, role });
  const res = await request(app).post('/v1/admin/auth/login').send({ email, password: PASSWORD });
  if (res.status !== 200)
    throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { email, token: res.body.token, staff: res.body.staff };
}

export async function createProviderWithKey(options = {}) {
  const { provider, webhookSecret } = await mapping.createProvider(
    {
      name: options.name ?? 'Test CM',
      code: options.code ?? unique('cm'),
      webhookUrl: options.webhookUrl ?? 'http://localhost:9/webhooks',
      ackTimeoutMinutes: options.ackTimeoutMinutes,
    },
    { actor: ACTOR },
  );
  const { apiKey, key } = await access.issueApiKey(
    { ownerType: 'provider', ownerId: provider.id, environment: 'test' },
    { actor: ACTOR },
  );
  return { provider, apiKey, key, webhookSecret };
}

export async function createPartnerWithKey(options = {}) {
  const { partner, webhookSecret } = await partners.createPartner(
    {
      name: options.name ?? unique('Partner'),
      legalName: 'Partner LLC',
      taxId: 'GE-123',
      billingEmail: 'billing@partner.example',
      webhookUrl: options.webhookUrl ?? 'http://localhost:9/webhooks',
    },
    { actor: ACTOR },
  );
  const { apiKey, key } = await access.issueApiKey(
    { ownerType: 'partner', ownerId: partner.id, environment: 'test' },
    { actor: ACTOR },
  );
  return { partner, apiKey, key, webhookSecret };
}

export const HOTEL = {
  name: 'Hotel A Tbilisi',
  countryCode: 'GE',
  city: 'Tbilisi',
  address: '1 Rustaveli Ave',
  latitude: 41.6938,
  longitude: 44.8015,
  starRating: 4,
  currency: 'USD',
  timezone: 'Asia/Tbilisi',
  description: 'Central hotel',
};

export const ROOM_TYPES = [
  {
    roomTypeCode: 'STD-DBL',
    name: 'Standard Double',
    maxAdults: 2,
    maxChildren: 1,
    maxOccupancy: 3,
  },
  { roomTypeCode: 'FAM', name: 'Family Room', maxAdults: 3, maxChildren: 2, maxOccupancy: 4 },
];

export const RATE_PLANS = [
  {
    ratePlanCode: 'BB-FLEX',
    name: 'Bed & Breakfast, flexible',
    mealPlan: 'BB',
    currency: 'USD',
    roomTypeCodes: ['STD-DBL', 'FAM'],
    cancellationPolicy: { freeUntilDaysBefore: 3, penalty: { type: 'nights', value: 1 } },
  },
  {
    ratePlanCode: 'RO-NR',
    name: 'Room only, non-refundable',
    mealPlan: 'RO',
    currency: 'USD',
    roomTypeCodes: ['STD-DBL'],
    cancellationPolicy: { freeUntilDaysBefore: null, penalty: { type: 'percent', value: 100 } },
  },
];

/** Full product sync through the Provider API: property, room types, rate plans. */
export async function syncProduct(app, apiKey, propertyCode, overrides = {}) {
  const auth = { Authorization: `Bearer ${apiKey}` };
  const property = await request(app)
    .put(`/v1/provider/properties/${propertyCode}`)
    .set(auth)
    .send({ ...HOTEL, ...overrides.hotel });
  const roomTypes = await request(app)
    .put(`/v1/provider/properties/${propertyCode}/room-types`)
    .set(auth)
    .send({ roomTypes: overrides.roomTypes ?? ROOM_TYPES });
  const ratePlans = await request(app)
    .put(`/v1/provider/properties/${propertyCode}/rate-plans`)
    .set(auth)
    .send({ ratePlans: overrides.ratePlans ?? RATE_PLANS });
  return { property, roomTypes, ratePlans };
}
