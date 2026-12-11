import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { resetDatabase } from './helpers.js';
import { createProviderWithKey, createStaff } from './fixtures.js';

const app = createApp();
let admin;
let support;
let cm;

const as = (staff) => ({ Authorization: `Bearer ${staff.token}` });
const CODES = Array.from({ length: 14 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`);

function record(runId, caseCode, body, staff = admin) {
  return request(app)
    .patch(`/v1/admin/certifications/${runId}/cases/${caseCode}`)
    .set(as(staff))
    .send(body);
}

beforeAll(async () => {
  await resetDatabase();
  admin = await createStaff(app, 'admin');
  support = await createStaff(app, 'support');
  cm = await createProviderWithKey();
});

describe('certification runs', () => {
  it('starts a run with C01-C14 pending and titles from the checklist', async () => {
    const res = await request(app)
      .post('/v1/admin/certifications')
      .set(as(admin))
      .send({ providerId: cm.provider.id, environment: 'test' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      providerId: cm.provider.id,
      environment: 'test',
      status: 'in_progress',
      completedAt: null,
    });
    expect(res.body.cases.map((c) => c.caseCode)).toEqual(CODES);
    expect(res.body.cases.every((c) => c.result === 'pending' && c.checkedBy === null)).toBe(true);
    expect(res.body.cases[12].title).toBe('Webhook endpoint down');
    expect(res.body.cases[13].title).toBe('Hotel switched off, then on');
  });

  it('passes when every case passes, fails when any fails, and reopens when one goes back to pending', async () => {
    const run = (
      await request(app)
        .post('/v1/admin/certifications')
        .set(as(admin))
        .send({ providerId: cm.provider.id, environment: 'test' })
    ).body;
    for (const code of CODES.slice(0, 13)) {
      const res = await record(run.id, code, { result: 'pass', evidence: `log for ${code}` });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('in_progress');
    }
    const done = await record(run.id, 'C14', { result: 'pass' });
    expect(done.body.status).toBe('passed');
    expect(done.body.completedAt).not.toBe(null);
    expect(done.body.cases[0]).toMatchObject({
      result: 'pass',
      evidence: 'log for C01',
      checkedBy: `staff:${admin.staff.id}`,
    });

    const failed = await record(run.id, 'C13', { result: 'fail', evidence: 'no pull after 503' });
    expect(failed.body.status).toBe('failed');
    // Omitting evidence keeps the stored evidence; null clears it.
    const kept = await record(run.id, 'C13', { result: 'fail' });
    expect(kept.body.cases[12].evidence).toBe('no pull after 503');
    const reopened = await record(run.id, 'C13', { result: 'pending', evidence: null });
    expect(reopened.body).toMatchObject({ status: 'in_progress', completedAt: null });
    expect(reopened.body.cases[12].evidence).toBe(null);

    const fetched = await request(app).get(`/v1/admin/certifications/${run.id}`).set(as(support));
    expect(fetched.body).toEqual(reopened.body);

    const audit = await request(app)
      .get(`/v1/admin/audit-logs?entityId=${run.id}&limit=100`)
      .set(as(admin));
    expect(audit.body.data.filter((a) => a.action === 'certification.case')).toHaveLength(17);
  });

  it('lists runs newest first, filtered by provider', async () => {
    const other = await createProviderWithKey();
    await request(app)
      .post('/v1/admin/certifications')
      .set(as(admin))
      .send({ providerId: other.provider.id, environment: 'live' });
    const all = await request(app).get('/v1/admin/certifications?limit=2').set(as(support));
    expect(all.body.data).toHaveLength(2);
    expect(all.body.data[0].providerId).toBe(other.provider.id);
    const next = await request(app)
      .get(`/v1/admin/certifications?limit=2&cursor=${all.body.nextCursor}`)
      .set(as(support));
    expect(next.body.data).toHaveLength(1);
    expect(next.body.nextCursor).toBe(null);
    const mine = await request(app)
      .get(`/v1/admin/certifications?providerId=${cm.provider.id}`)
      .set(as(admin));
    expect(mine.body.data).toHaveLength(2);
  });

  it('rejects unknown providers, runs and case codes, and support staff writes', async () => {
    const unknownProvider = await request(app)
      .post('/v1/admin/certifications')
      .set(as(admin))
      .send({ providerId: 'prov_nope', environment: 'test' });
    expect(unknownProvider.status).toBe(404);
    expect((await record('cert_nope', 'C01', { result: 'pass' })).status).toBe(404);
    const run = (await request(app).get('/v1/admin/certifications?limit=1').set(as(admin))).body
      .data[0];
    expect((await record(run.id, 'C15', { result: 'pass' })).status).toBe(400);
    expect((await record(run.id, 'C01', { result: 'maybe' })).status).toBe(400);
    expect((await record(run.id, 'C01', { result: 'pass' }, support)).status).toBe(403);
    const supportStart = await request(app)
      .post('/v1/admin/certifications')
      .set(as(support))
      .send({ providerId: cm.provider.id, environment: 'test' });
    expect(supportStart.status).toBe(403);
  });
});
