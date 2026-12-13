/**
 * Demo UI (port 4000): one page with a B2B partner on the left, the Universal API in the middle
 * and the mock channel manager on the right, so a booking can be watched end to end.
 *
 * Local demo only: it holds the partners' test keys and a staff login, and forwards the page's
 * calls with them. Never expose it outside your machine.
 *
 *   GET  /                          the page
 *   GET  /api/config                partner and mock CM ids (to tell messages apart)
 *   *    /api/partner/:p/<path>     Partner API as partner a or b   -> UA_BASE_URL/<path>
 *   GET  /api/admin/<path>          Admin API with a staff token    -> UA_BASE_URL/admin/<path>
 *   *    /api/cm/<path>             mock channel manager control    -> MOCK_CM_URL/<path>
 *   GET  /api/partner-events/:p     webhooks partner a or b received (mock partner)
 *
 * Env: UA_BASE_URL, MOCK_CM_URL, MOCK_PARTNER_URL, MOCK_CM_PROVIDER_ID, PARTNER_A_ID, PARTNER_A_API_KEY, PARTNER_B_ID,
 * PARTNER_B_API_KEY, ADMIN_EMAIL, ADMIN_PASSWORD, PORT.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const env = process.env;
const UA = (env.UA_BASE_URL ?? 'http://localhost:3000/v1').replace(/\/$/, '');
const CM = (env.MOCK_CM_URL ?? 'http://localhost:4001').replace(/\/$/, '');
const PARTNER_SIM = (env.MOCK_PARTNER_URL ?? 'http://localhost:4002').replace(/\/$/, '');
const PARTNERS = {
  a: { id: env.PARTNER_A_ID ?? null, key: env.PARTNER_A_API_KEY },
  b: { id: env.PARTNER_B_ID ?? null, key: env.PARTNER_B_API_KEY },
};
const PAGE = fileURLToPath(new URL('./index.html', import.meta.url));

function log(msg, fields = {}) {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), app: 'demo-ui', msg, ...fields })}\n`,
  );
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, body, type = 'application/json') {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

/** Forward one call and hand back its status and JSON body (or text). */
async function forward(url, { method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(url, {
    method,
    headers: { Accept: 'application/json', ...headers },
    body: body && method !== 'GET' && method !== 'HEAD' ? body : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { text };
  }
  return [response.status, json];
}

let staff = { token: null, expiresAt: 0 };

async function staffToken(force = false) {
  if (!force && staff.token && Date.now() < staff.expiresAt - 30_000) return staff.token;
  const [status, body] = await forward(`${UA}/admin/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }),
  });
  if (status !== 200) {
    throw Object.assign(new Error(`staff login failed with ${status}`), { status: 502, body });
  }
  staff = { token: body.token, expiresAt: Date.parse(body.expiresAt) };
  return staff.token;
}

async function admin(path) {
  let [status, body] = await forward(`${UA}/admin/${path}`, {
    headers: { Authorization: `Bearer ${await staffToken()}` },
  });
  if (status === 401) {
    [status, body] = await forward(`${UA}/admin/${path}`, {
      headers: { Authorization: `Bearer ${await staffToken(true)}` },
    });
  }
  return [status, body];
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const rest = (prefix) => path.slice(prefix.length) + url.search;

  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    return send(res, 200, await readFile(PAGE, 'utf8'), 'text/html; charset=utf-8');
  }
  if (req.method === 'GET' && path === '/api/config') {
    return send(res, 200, {
      partners: { a: PARTNERS.a.id, b: PARTNERS.b.id },
      providerId: env.MOCK_CM_PROVIDER_ID ?? null,
    });
  }

  const partner = path.match(/^\/api\/partner\/([ab])\//);
  if (partner) {
    const { key } = PARTNERS[partner[1]];
    if (!key) return send(res, 500, { error: `no key for partner ${partner[1]}` });
    const headers = { Authorization: `Bearer ${key}` };
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    if (req.headers['idempotency-key']) headers['Idempotency-Key'] = req.headers['idempotency-key'];
    const [status, body] = await forward(`${UA}/${rest(partner[0])}`, {
      method: req.method,
      headers,
      body: await readBody(req),
    });
    return send(res, status, body);
  }

  if (req.method === 'GET' && path.startsWith('/api/admin/')) {
    const [status, body] = await admin(rest('/api/admin/'));
    return send(res, status, body);
  }

  if (path.startsWith('/api/cm/')) {
    const headers = req.headers['content-type'] ? { 'Content-Type': 'application/json' } : {};
    const [status, body] = await forward(`${CM}/${rest('/api/cm/')}`, {
      method: req.method,
      headers,
      body: await readBody(req),
    });
    return send(res, status, body);
  }

  const events = path.match(/^\/api\/partner-events\/([ab])$/);
  if (req.method === 'GET' && events) {
    const [status, body] = await forward(`${PARTNER_SIM}/control/events?partner=${events[1]}`);
    return send(res, status, body);
  }

  return send(res, 404, { error: 'not found' });
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    log('request failed', { path: req.url, error: err.message });
    send(res, err.status ?? 502, { error: err.message, details: err.body });
  });
});

const port = Number(env.PORT ?? 4000);
server.listen(port, () => log('demo-ui listening', { port, ua: UA, cm: CM }));
const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
