import express from 'express';
import { openApiValidator } from '../../shared/openapi.js';
import { notFoundHandler } from '../../shared/http.js';

/** Partner API (/v1/...), used by B2B platforms. */
export function buildPartnerRouter() {
  const router = express.Router();
  router.use(express.json({ limit: '256kb' }));
  router.use(openApiValidator('partner'));
  router.use(notFoundHandler);
  return router;
}
