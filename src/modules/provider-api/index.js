import express from 'express';
import { openApiValidator } from '../../shared/openapi.js';
import { notFoundHandler } from '../../shared/http.js';

/** Provider API (/v1/provider/...), used by channel managers. */
export function buildProviderRouter() {
  const router = express.Router();
  router.use('/properties/:propertyCode/ari', express.json({ limit: '5mb' }));
  router.use(express.json({ limit: '256kb' }));
  router.use(openApiValidator('provider'));
  router.use(notFoundHandler);
  return router;
}
