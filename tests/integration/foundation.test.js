import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app.js';

const app = createApp();

describe('foundation', () => {
  it('answers health without a key', async () => {
    const res = await request(app).get('/v1/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('checks database and Redis for readiness', async () => {
    const res = await request(app).get('/v1/ready');
    expect(res.status).toBe(200);
    expect(res.body.checks).toEqual({ database: 'ok', redis: 'ok' });
  });

  it('echoes a client request id and generates one otherwise', async () => {
    const echoed = await request(app).get('/v1/health').set('X-Request-Id', 'abc-123');
    expect(echoed.headers['x-request-id']).toBe('abc-123');
    const generated = await request(app)
      .get('/v1/health')
      .set('X-Request-Id', 'bad id with spaces');
    expect(generated.headers['x-request-id']).toMatch(/^req_/);
  });

  it('returns the standard error shape with the request id for unknown routes', async () => {
    const res = await request(app).get('/nowhere').set('X-Request-Id', 'trace-1');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: { code: 'not_found', message: expect.any(String), details: {}, requestId: 'trace-1' },
    });
  });

  it('sets security headers and no x-powered-by', async () => {
    const res = await request(app).get('/v1/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('serves Swagger UI and the raw contract files', async () => {
    for (const group of ['provider', 'partner', 'admin']) {
      const page = await request(app).get(`/docs/${group}/`);
      expect(page.status).toBe(200);
      expect(page.text).toContain('swagger-ui');
      const spec = await request(app).get(`/openapi/${group}.yaml`);
      expect(spec.status).toBe(200);
      expect(spec.text).toContain('openapi: 3.1.0');
    }
    expect((await request(app).get('/openapi/components.yaml')).status).toBe(200);
  });
});
