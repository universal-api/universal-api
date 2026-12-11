import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/shared/db.js';
import { getQueue, QUEUE_NAMES } from '../../src/shared/queue.js';
import { addDays, todayIn } from '../../src/shared/dates.js';
import * as sync from '../../src/modules/sync/index.js';
import * as mapping from '../../src/modules/mapping/index.js';
import { resetDatabase } from './helpers.js';
import { createProviderWithKey, createStaff, syncProduct } from './fixtures.js';

const app = createApp();
let cm;
let staffAuth;

async function connectionOf(code) {
  return prisma.connection.findFirst({ where: { propertyCode: code } });
}

async function loadDays(code, days) {
  const today = todayIn('UTC');
  const res = await request(app)
    .post(`/v1/provider/properties/${code}/ari`)
    .set({ Authorization: `Bearer ${cm.apiKey}` })
    .send({
      messageId: `load-${code}-${days}`,
      sentAt: new Date().toISOString(),
      availability: ['STD-DBL', 'FAM'].map((roomTypeCode) => ({
        roomTypeCode,
        dateFrom: today,
        dateTo: addDays(today, days - 1),
        count: 2,
      })),
    });
  expect(res.status).toBe(202);
  expect(await sync.processMessage(res.body.id)).toBe('processed');
}

beforeAll(async () => {
  await resetDatabase();
  await getQueue(QUEUE_NAMES.ari).obliterate({ force: true });
  cm = await createProviderWithKey();
  staffAuth = { Authorization: `Bearer ${(await createStaff(app)).token}` };
  await syncProduct(app, cm.apiKey, 'HEALTHY');
  await syncProduct(app, cm.apiKey, 'SHORT');
  await syncProduct(app, cm.apiKey, 'EMPTY');
  await syncProduct(app, cm.apiKey, 'STALE');
  await loadDays('HEALTHY', 400);
  await loadDays('SHORT', 30);
  await loadDays('STALE', 400);
  await prisma.connection.update({
    where: { id: (await connectionOf('STALE')).id },
    data: { lastMessageAt: new Date(Date.now() - 30 * 3600_000) },
  });
});

describe('connection health', () => {
  it('flags short horizons, missing availability and stale connections only', async () => {
    const alerts = await mapping.connectionHealthAlerts();
    const byCode = (type) =>
      alerts
        .filter((a) => a.type === type)
        .map((a) => a.details.propertyCode)
        .sort();
    expect(byCode('connection_short_horizon')).toEqual(['EMPTY', 'SHORT']);
    expect(byCode('connection_stale')).toEqual(['STALE']);

    const short = alerts.find((a) => a.details.propertyCode === 'SHORT');
    expect(short.details.horizonDate).toBe(addDays(todayIn('UTC'), 29));
    expect(short.severity).toBe('warning');
  });

  it('treats a connection with no message as stale once it is old enough', async () => {
    const empty = await connectionOf('EMPTY');
    await prisma.connection.update({
      where: { id: empty.id },
      data: { connectedAt: new Date(Date.now() - 48 * 3600_000) },
    });
    const alerts = await mapping.connectionHealthAlerts();
    expect(alerts.some((a) => a.type === 'connection_stale' && a.entityId === empty.id)).toBe(true);
  });

  it('ignores disconnected connections', async () => {
    await request(app)
      .delete('/v1/provider/properties/SHORT')
      .set({ Authorization: `Bearer ${cm.apiKey}` })
      .expect(200);
    const alerts = await mapping.connectionHealthAlerts();
    expect(alerts.some((a) => a.details.propertyCode === 'SHORT')).toBe(false);
  });

  it('the hourly check logs and counts alerts', async () => {
    expect(await mapping.checkConnectionHealth()).toBeGreaterThanOrEqual(2);
  });
});

describe('GET /admin/alerts', () => {
  it('lists failed messages and connection alerts, critical first', async () => {
    const bad = await request(app)
      .post('/v1/provider/properties/HEALTHY/ari')
      .set({ Authorization: `Bearer ${cm.apiKey}` })
      .send({
        messageId: 'bad-codes',
        sentAt: new Date().toISOString(),
        availability: [
          { roomTypeCode: 'GHOST', dateFrom: todayIn('UTC'), dateTo: todayIn('UTC'), count: 1 },
        ],
      });
    expect(await sync.processMessage(bad.body.id)).toBe('failed');

    const res = await request(app).get('/v1/admin/alerts').set(staffAuth);
    expect(res.status).toBe(200);
    const types = res.body.data.map((a) => a.type);
    expect(types).toContain('message_failed');
    expect(types).toContain('connection_stale');
    expect(types).toContain('connection_short_horizon');
    const severities = res.body.data.map((a) => a.severity);
    expect(severities.indexOf('warning')).toBeGreaterThan(severities.lastIndexOf('critical'));
    expect(res.body.data.find((a) => a.type === 'message_failed').entityId).toBe(bad.body.id);
  });

  it('requires staff auth', async () => {
    const res = await request(app)
      .get('/v1/admin/alerts')
      .set({ Authorization: `Bearer ${cm.apiKey}` });
    expect(res.status).toBe(403);
  });
});
