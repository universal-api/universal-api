import express from 'express';
import helmet from 'helmet';
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import { allQueues } from '../../shared/queue.js';
import { sha256Hex } from '../../shared/crypto.js';
import { now } from '../../shared/clock.js';
import * as access from '../access/index.js';

const BASE_PATH = '/admin/queues';
const CACHE_MS = 60_000;

/**
 * HTTP Basic auth with staff credentials: a browser cannot attach a bearer token to a UI page.
 * Successful checks are cached for a minute so argon2 does not run on every asset request.
 */
function staffBasicAuth() {
  const verified = new Map();
  const challenge = (res) =>
    res
      .status(401)
      .set('WWW-Authenticate', 'Basic realm="Universal API queues", charset="UTF-8"')
      .json({ error: { code: 'unauthorized', message: 'Staff login required', details: {} } });

  return async (req, res, next) => {
    const header = req.get('authorization') ?? '';
    if (!header.startsWith('Basic ')) return challenge(res);
    const cacheKey = sha256Hex(header);
    const cachedUntil = verified.get(cacheKey);
    if (cachedUntil && cachedUntil > now().getTime()) return next();

    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator < 1) return challenge(res);
    const staff = await access.verifyStaffPassword(
      decoded.slice(0, separator),
      decoded.slice(separator + 1),
    );
    if (!staff) return challenge(res);
    verified.set(cacheKey, now().getTime() + CACHE_MS);
    next();
  };
}

/** Bull Board for every queue, at /admin/queues. */
export function buildQueueDashboard() {
  const serverAdapter = new ExpressAdapter();
  serverAdapter.setBasePath(BASE_PATH);
  createBullBoard({
    queues: allQueues().map((queue) => new BullMQAdapter(queue)),
    serverAdapter,
  });

  const router = express.Router();
  router.use(staffBasicAuth());
  // The dashboard ships inline scripts and styles; relax CSP for this staff-only page only.
  router.use(helmet({ contentSecurityPolicy: false }));
  router.use(serverAdapter.getRouter());
  return router;
}
