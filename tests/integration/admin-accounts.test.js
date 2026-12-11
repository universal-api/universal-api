import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/shared/db.js';
import { config } from '../../src/shared/config.js';
import { decryptSecret } from '../../src/shared/crypto.js';
import { resetDatabase } from './helpers.js';
import { createProviderWithKey, createStaff, syncProduct } from './fixtures.js';

const app = createApp();
let auth;
let staff;

beforeAll(async () => {
  await resetDatabase();
  staff = await createStaff(app, 'admin');
  auth = { Authorization: `Bearer ${staff.token}` };
});

describe('admin accounts', () => {
  it('registers a provider and returns its webhook secret once, encrypted at rest', async () => {
    const res = await request(app)
      .post('/v1/admin/providers')
      .set(auth)
      .send({ name: 'Exely', code: 'exely', webhookUrl: 'https://cm.example/hooks' });
    expect(res.status).toBe(201);
    expect(res.body.provider).toMatchObject({
      code: 'exely',
      status: 'active',
      ackTimeoutMinutes: 15,
    });
    expect(res.body.webhookSecret).toMatch(/^whsec_/);

    const stored = await prisma.provider.findUnique({ where: { id: res.body.provider.id } });
    expect(stored.webhookSecretEnc).not.toContain(res.body.webhookSecret);
    expect(decryptSecret(stored.webhookSecretEnc, config.encryptionKey)).toBe(
      res.body.webhookSecret,
    );

    const list = await request(app).get('/v1/admin/providers').set(auth);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(res.body.webhookSecret);

    const duplicate = await request(app)
      .post('/v1/admin/providers')
      .set(auth)
      .send({ name: 'Exely again', code: 'exely' });
    expect(duplicate.status).toBe(409);
  });

  it('issues a key once and lets staff revoke it', async () => {
    const created = await request(app).post('/v1/admin/partners').set(auth).send({
      name: "I'am Georgia",
      legalName: "I'am Georgia LLC",
      taxId: '400000000',
      billingEmail: 'billing@iamgeorgia.example',
      webhookUrl: 'https://iamgeorgia.example/hooks',
    });
    expect(created.status).toBe(201);
    const partnerId = created.body.partner.id;

    const issued = await request(app)
      .post(`/v1/admin/partners/${partnerId}/keys`)
      .set(auth)
      .send({ environment: 'test' });
    expect(issued.status).toBe(201);
    expect(issued.body.apiKey).toMatch(/^ua_test_[A-Za-z0-9_-]{43}$/);
    expect(issued.body.key).toMatchObject({
      ownerType: 'partner',
      ownerId: partnerId,
      scopes: ['partner:read', 'partner:book'],
      keyPrefix: issued.body.apiKey.slice(0, 12),
      revokedAt: null,
    });

    const works = await request(app)
      .get('/v1/properties')
      .set({ Authorization: `Bearer ${issued.body.apiKey}` });
    expect(works.status).not.toBe(401);

    const revoked = await request(app)
      .post(`/v1/admin/keys/${issued.body.key.id}/revoke`)
      .set(auth);
    expect(revoked.status).toBe(200);
    expect(revoked.body.revokedAt).not.toBe(null);
    const refused = await request(app)
      .get('/v1/properties')
      .set({ Authorization: `Bearer ${issued.body.apiKey}` });
    expect(refused.status).toBe(401);
  });

  it('answers 404 for keys of unknown owners', async () => {
    const res = await request(app)
      .post('/v1/admin/providers/prov_unknown/keys')
      .set(auth)
      .send({ environment: 'test' });
    expect(res.status).toBe(404);
  });

  it('activates, suspends and edits content of properties, with an audit trail', async () => {
    const cm = await createProviderWithKey();
    const { property } = await syncProduct(app, cm.apiKey, 'HOTEL-ADMIN');
    const id = property.body.propertyId;

    const pending = await request(app).get('/v1/admin/properties?status=pending').set(auth);
    expect(pending.body.data.map((p) => p.id)).toContain(id);
    expect(pending.body.data.find((p) => p.id === id).connection).toMatchObject({
      providerId: cm.provider.id,
      propertyCode: 'HOTEL-ADMIN',
      status: 'active',
    });

    const activated = await request(app).post(`/v1/admin/properties/${id}/activate`).set(auth);
    expect(activated.status).toBe(200);
    expect(activated.body.status).toBe('active');

    const content = await request(app)
      .patch(`/v1/admin/properties/${id}/content`)
      .set(auth)
      .send({ photos: ['https://cdn.example/1.jpg'], amenities: ['wifi', 'parking'] });
    expect(content.status).toBe(200);
    expect(content.body.content).toEqual({
      description: null,
      photos: ['https://cdn.example/1.jpg'],
      amenities: ['wifi', 'parking'],
    });

    const suspended = await request(app).post(`/v1/admin/properties/${id}/suspend`).set(auth);
    expect(suspended.body.status).toBe('suspended');

    const logs = await request(app)
      .get(`/v1/admin/audit-logs?entity=property&entityId=${id}`)
      .set(auth);
    expect(logs.body.data.map((entry) => entry.action)).toEqual([
      'property.suspend',
      'property.content.update',
      'property.activate',
    ]);
    expect(logs.body.data[0]).toMatchObject({
      actor: `staff:${staff.staff.id}`,
      before: { status: 'active' },
      after: { status: 'suspended' },
    });

    expect(
      (await request(app).post('/v1/admin/properties/prop_nope/activate').set(auth)).status,
    ).toBe(404);
  });

  it('paginates with an opaque cursor', async () => {
    for (let i = 0; i < 3; i += 1) await createProviderWithKey();
    const first = await request(app).get('/v1/admin/providers?limit=2').set(auth);
    expect(first.body.data).toHaveLength(2);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await request(app)
      .get(`/v1/admin/providers?limit=2&cursor=${first.body.nextCursor}`)
      .set(auth);
    const ids = [...first.body.data, ...second.body.data].map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    const bad = await request(app).get('/v1/admin/providers?cursor=garbage!').set(auth);
    expect(bad.status).toBe(400);
  });
});
