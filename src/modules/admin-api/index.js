import express from 'express';
import { openApiValidator } from '../../shared/openapi.js';
import { notFoundHandler } from '../../shared/http.js';

/** Admin API (/v1/admin/...), used by staff. */
export function buildAdminRouter() {
  const router = express.Router();
  router.use(express.json({ limit: '256kb' }));
  router.use(openApiValidator('admin'));
  router.use(notFoundHandler);
  return router;
}

export function buildQueueDashboard() {
  const router = express.Router();
  router.use(notFoundHandler);
  return router;
}
