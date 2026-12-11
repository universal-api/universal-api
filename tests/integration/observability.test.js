import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { registry, startMetricsServer } from '../../src/shared/metrics.js';
import { resetDatabase } from './helpers.js';
import { PASSWORD, createPartnerWithKey, createStaff } from './fixtures.js';

const app = createApp();
let staff;
let metricsServer;
let metricsPort;

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

beforeAll(async () => {
  await resetDatabase();
  staff = await createStaff(app, 'support');
  metricsPort = await freePort();
  metricsServer = startMetricsServer(metricsPort);
  await new Promise((resolve) => metricsServer.once('listening', resolve));
});

afterAll(async () => {
  // fetch keeps connections alive; close them so the server can stop.
  metricsServer.closeAllConnections();
  await new Promise((resolve) => metricsServer.close(resolve));
});

describe('metrics', () => {
  it('serves Prometheus metrics on the internal port, with request durations by route group', async () => {
    const partner = await createPartnerWithKey();
    await request(app)
      .get('/v1/properties')
      .set({ Authorization: `Bearer ${partner.apiKey}` })
      .expect(200);
    await request(app).get('/v1/admin/alerts').expect(401);

    const res = await fetch(`http://127.0.0.1:${metricsPort}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    const text = await res.text();
    expect(text).toMatch(
      /ua_http_request_duration_seconds_count\{[^}]*group="partner"[^}]*status="200"[^}]*\} \d+/,
    );
    expect(text).toMatch(
      /ua_http_request_duration_seconds_count\{[^}]*group="admin"[^}]*status="401"[^}]*\} \d+/,
    );
    for (const name of [
      'ua_ari_messages_total',
      'ua_ari_processing_duration_seconds',
      'ua_webhook_deliveries_total',
      'ua_booking_transitions_total',
    ]) {
      expect(text).toContain(`# TYPE ${name}`);
    }
    expect(await registry.metrics()).toContain('process_cpu_seconds_total');
    expect((await fetch(`http://127.0.0.1:${metricsPort}/other`)).status).toBe(404);
  });

  it('is not exposed on the public API port', async () => {
    expect((await request(app).get('/metrics')).status).toBe(404);
  });
});

describe('Bull Board', () => {
  it('asks for staff credentials', async () => {
    const res = await request(app).get('/admin/queues');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Basic /);
    const wrong = await request(app).get('/admin/queues').auth(staff.email, 'wrong-password-123');
    expect(wrong.status).toBe(401);
  });

  it('shows every queue to staff', async () => {
    const page = await request(app).get('/admin/queues').auth(staff.email, PASSWORD);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    const api = await request(app).get('/admin/queues/api/queues').auth(staff.email, PASSWORD);
    expect(api.status).toBe(200);
    const names = api.body.queues.map((q) => q.name);
    expect(names).toEqual(expect.arrayContaining(['ari', 'delivery', 'maintenance']));
  });
});
