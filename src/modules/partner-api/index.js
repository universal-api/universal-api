import express from 'express';
import { openApiValidator } from '../../shared/openapi.js';
import { notFoundHandler } from '../../shared/http.js';
import * as access from '../access/index.js';

/**
 * Partner API (/v1/...), used by B2B platforms. The partner is the owner of the key.
 * @param {{ rateLimit: number }} options
 */
export function buildPartnerRouter({ rateLimit }) {
  const router = express.Router();
  router.use(access.authenticateApiKey('partner'));
  router.use(access.rateLimitPerPrincipal('partner', rateLimit));
  router.use(express.json({ limit: '256kb' }));
  router.use(openApiValidator('partner'));

  router.use(notFoundHandler);
  return router;
}
