/** Tiny JSON HTTP helpers on node:http, so the simulator has no dependencies. */
export function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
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

export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

export function parseJson(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 });
  }
}

/**
 * Find the handler for a request. Keys look like 'GET /path' or 'POST /control/chaos/:mode';
 * `:name` segments are put on req.params.
 */
function match(routes, method, path) {
  const exact = routes[`${method} ${path}`];
  if (exact) return { handler: exact, params: {} };
  const parts = path.split('/');
  for (const [key, handler] of Object.entries(routes)) {
    const [keyMethod, pattern] = key.split(' ');
    if (keyMethod !== method || !pattern.includes(':')) continue;
    const patternParts = pattern.split('/');
    if (patternParts.length !== parts.length) continue;
    const params = {};
    const ok = patternParts.every((part, i) => {
      if (part.startsWith(':')) {
        params[part.slice(1)] = decodeURIComponent(parts[i]);
        return parts[i] !== '';
      }
      return part === parts[i];
    });
    if (ok) return { handler, params };
  }
  return null;
}

/**
 * Route table: { 'GET /path': handler(req, rawBody) }. Handlers return [status, json].
 * @param {Record<string, Function>} routes
 */
export function router(routes, log) {
  return async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const found = match(routes, req.method, path);
    if (!found) return sendJson(res, 404, { error: 'not found' });
    req.params = found.params;
    const { handler } = found;
    try {
      const raw = await readBody(req);
      const [status, body] = await handler(req, raw);
      sendJson(res, status, body);
    } catch (err) {
      log('request failed', { path, error: err.message });
      sendJson(res, err.status ?? 500, { error: err.message, details: err.body });
    }
  };
}
