import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import swaggerUi from 'swagger-ui-express';
import { config } from './config.js';

export const OPENAPI_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../openapi',
);

/** @param {'provider' | 'partner' | 'admin'} group */
export function specPath(group) {
  return path.join(OPENAPI_DIR, `${group}.yaml`);
}

/**
 * Runtime validation against the same file CMs and partners build with.
 * Responses are validated in the test environment only.
 * @param {'provider' | 'partner' | 'admin'} group
 */
export function openApiValidator(group) {
  return OpenApiValidator.middleware({
    apiSpec: specPath(group),
    validateRequests: { allowUnknownQueryParameters: false, coerceTypes: true, allErrors: true },
    validateResponses: config.isTest ? { removeAdditional: false } : false,
    validateSecurity: false,
    validateFormats: true,
    ignoreUndocumented: false,
    $refParser: { mode: 'dereference' },
  });
}

/**
 * Swagger UI pages at /docs/<group>. The YAML files are served as they are,
 * so the UI resolves components.yaml itself and no YAML parser runs in production.
 * @param {import('express').Express} app
 */
export function mountDocs(app) {
  app.use('/openapi', express.static(OPENAPI_DIR, { index: false, fallthrough: false }));
  for (const group of ['provider', 'partner', 'admin']) {
    app.use(
      `/docs/${group}`,
      swaggerUi.serveFiles(undefined, {
        swaggerOptions: { url: `/openapi/${group}.yaml` },
      }),
      swaggerUi.setup(undefined, {
        customSiteTitle: `Universal API: ${group} API`,
        swaggerOptions: { url: `/openapi/${group}.yaml` },
      }),
    );
  }
}
