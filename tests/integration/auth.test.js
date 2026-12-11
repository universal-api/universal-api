import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/shared/db.js';
import { freezeClock, resetClock } from '../../src/shared/clock.js';
import * as access from '../../src/modules/access/index.js';
import { resetDatabase } from './helpers.js';
import {
  ACTOR,
  PASSWORD,
  createPartnerWithKey,
  createProviderWithKey,
  createStaff,
} from './fixtures.js';

const app = createApp();
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

let cm;
let partner;
let admin;

beforeAll(async () => {
  await resetDatabase();
  cm = await createProviderWithKey();
  partner = await createPartnerWithKey();
  admin = await createStaff(app, 'admin');
});

afterEach(() => resetClock());

describe('API keys', () => {
  it('refuses a missing, malformed or unknown key with 401', async () => {
    for (const headers of [
      {},
      { Authorization: 'Basic abc' },
      bearer('not-a-key'),
      bearer(`ua_test_${'A'.repeat(43)}`),
    ]) {
      const res = await request(app).get('/v1/provider/properties/H1/status').set(headers);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('unauthorized');
      expect(res.body.error.requestId).toMatch(/^req_/);
    }
  });

  it('generates 32-byte keys with the environment prefix and stores only the hash', async () => {
    const { plaintext, prefix, hash } = access.generateApiKey('test');
    expect(plaintext).toMatch(access.API_KEY_PATTERN);
    expect(prefix).toBe(plaintext.slice(0, 12));
    expect(hash).toHaveLength(64);
    const stored = await prisma.apiKey.findUnique({ where: { id: cm.key.id } });
    expect(stored.keyHash).not.toContain(cm.apiKey);
    expect(JSON.stringify(stored)).not.toContain(cm.apiKey);
  });

  it('refuses live keys outside production', async () => {
    const live = await access.issueApiKey(
      { ownerType: 'provider', ownerId: cm.provider.id, environment: 'live' },
      { actor: ACTOR },
    );
    const res = await request(app)
      .get('/v1/provider/properties/H1/status')
      .set(bearer(live.apiKey));
    expect(res.status).toBe(401);
    expect(res.body.error.message).toMatch(/production/);
  });

  it('refuses revoked keys', async () => {
    const extra = await access.issueApiKey(
      { ownerType: 'provider', ownerId: cm.provider.id, environment: 'test' },
      { actor: ACTOR },
    );
    await access.revokeApiKey(extra.key.id, { actor: ACTOR });
    const res = await request(app)
      .get('/v1/provider/properties/H1/status')
      .set(bearer(extra.apiKey));
    expect(res.status).toBe(401);
  });

  it('answers 403 when a key is used on the wrong route group', async () => {
    const partnerOnProvider = await request(app)
      .get('/v1/provider/properties/H1/status')
      .set(bearer(partner.apiKey));
    expect(partnerOnProvider.status).toBe(403);
    expect(partnerOnProvider.body.error.code).toBe('forbidden');

    const providerOnPartner = await request(app).get('/v1/properties').set(bearer(cm.apiKey));
    expect(providerOnPartner.status).toBe(403);

    const keyOnAdmin = await request(app).get('/v1/admin/providers').set(bearer(cm.apiKey));
    expect(keyOnAdmin.status).toBe(403);
  });

  it('refuses keys of a suspended account', async () => {
    const suspended = await createProviderWithKey();
    await prisma.provider.update({
      where: { id: suspended.provider.id },
      data: { status: 'suspended' },
    });
    const res = await request(app)
      .get('/v1/provider/properties/H1/status')
      .set(bearer(suspended.apiKey));
    expect(res.status).toBe(403);
  });

  it('refuses keys without the needed scope', async () => {
    await prisma.apiKey.update({ where: { id: cm.key.id }, data: { scopes: [] } });
    try {
      const res = await request(app)
        .get('/v1/provider/properties/H1/status')
        .set(bearer(cm.apiKey));
      expect(res.status).toBe(403);
      expect(res.body.error.message).toMatch(/provider:write/);
    } finally {
      await prisma.apiKey.update({
        where: { id: cm.key.id },
        data: { scopes: ['provider:write'] },
      });
    }
  });

  it('records when a key was last used', async () => {
    const fresh = await createProviderWithKey();
    await request(app).get('/v1/provider/properties/H1/status').set(bearer(fresh.apiKey));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stored = await prisma.apiKey.findUnique({ where: { id: fresh.key.id } });
    expect(stored.lastUsedAt).not.toBe(null);
  });
});

describe('staff auth', () => {
  it('logs in with argon2id-hashed passwords and returns a 15-minute token', async () => {
    const res = await request(app)
      .post('/v1/admin/auth/login')
      .send({ email: admin.email, password: PASSWORD });
    expect(res.status).toBe(200);
    const ttl = new Date(res.body.expiresAt).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(14 * 60_000);
    expect(ttl).toBeLessThanOrEqual(15 * 60_000);
    const user = await prisma.staffUser.findUnique({ where: { email: admin.email } });
    expect(user.passwordHash.startsWith('$argon2id$')).toBe(true);
  });

  it('refuses a wrong password or an unknown email with the same 401', async () => {
    const wrong = await request(app)
      .post('/v1/admin/auth/login')
      .send({ email: admin.email, password: 'nope' });
    const unknown = await request(app)
      .post('/v1/admin/auth/login')
      .send({ email: 'ghost@staff.example', password: 'nope' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it('refuses an expired or forged token', async () => {
    freezeClock(new Date(Date.now() + 16 * 60_000));
    const expired = await request(app).get('/v1/admin/providers').set(bearer(admin.token));
    expect(expired.status).toBe(401);
    resetClock();

    const [header, payload] = admin.token.split('.');
    const forged = await request(app)
      .get('/v1/admin/providers')
      .set(bearer(`${header}.${payload}.c2lnbmF0dXJl`));
    expect(forged.status).toBe(401);
  });

  it('lets support read but not issue keys, create accounts or change visibility', async () => {
    const support = await createStaff(app, 'support');
    expect((await request(app).get('/v1/admin/providers').set(bearer(support.token))).status).toBe(
      200,
    );
    const denied = [
      request(app).post('/v1/admin/providers').send({ name: 'X', code: 'x-cm' }),
      request(app).post(`/v1/admin/providers/${cm.provider.id}/keys`).send({ environment: 'test' }),
      request(app).post(`/v1/admin/keys/${cm.key.id}/revoke`),
      request(app).post('/v1/admin/properties/prop_x/activate'),
      request(app).post('/v1/admin/properties/prop_x/suspend'),
    ];
    for (const pending of denied) {
      const res = await pending.set(bearer(support.token));
      expect(res.status).toBe(403);
    }
  });
});

describe('rate limits', () => {
  it('answers 429 with Retry-After once a key passes its per-minute limit', async () => {
    const limited = createApp({ rateLimits: { provider: 2 } });
    const fresh = await createProviderWithKey();
    const call = () =>
      request(limited).get('/v1/provider/properties/H1/status').set(bearer(fresh.apiKey));
    expect((await call()).status).toBe(404);
    expect((await call()).status).toBe(404);
    const third = await call();
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('rate_limited');
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);

    // Limits are per key: another CM is not affected.
    const other = await createProviderWithKey();
    const res = await request(limited)
      .get('/v1/provider/properties/H1/status')
      .set(bearer(other.apiKey));
    expect(res.status).toBe(404);
  });
});
