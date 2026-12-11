import { createServer } from 'node:http';

/**
 * A local HTTP server that records webhook requests. `respond(path, status)` sets the status
 * code answered on a path (200 by default).
 */
export async function startWebhookReceiver() {
  const received = [];
  const statuses = new Map();
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      received.push({ path: req.url, headers: req.headers, raw, body: JSON.parse(raw || 'null') });
      res.writeHead(statuses.get(req.url) ?? 200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: (path) => `${base}${path}`,
    received,
    on: (path) => received.filter((r) => r.path === path),
    respond: (path, status) => statuses.set(path, status),
    clear: () => received.splice(0),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
