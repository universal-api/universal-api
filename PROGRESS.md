# Progress

| Phase                      | Status      | Checks                                                                                                                |
| -------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------- |
| 0. Foundation and contract | Done        | Compose starts (migrate, api, worker, postgres, redis); `redocly lint` clean; migration applies; lint and tests green |
| 1. Access and catalog      | Not started |                                                                                                                       |
| 2. ARI pipeline            | Not started |                                                                                                                       |
| 3. Search                  | Not started |                                                                                                                       |
| 4. Bookings and delivery   | Not started |                                                                                                                       |
| 5. Hardening and docs      | Not started |                                                                                                                       |

## Phase 0: what works

- Repo setup: ESLint (flat config) with `eslint-plugin-boundaries` enforcing "other modules only through `index.js`", "shared imports no module" and "tools never import `src/`" (each verified against a deliberately bad import), Prettier, Redocly.
- `src/shared`: validated config (fails fast with every problem listed), pino logger with redaction and the request id on every line, error types and mapping, clock, ids, money in cents, hotel-local dates, AES-256-GCM secrets, keyset pagination, Prometheus metrics, Sentry (off without DSN), graceful shutdown.
- `src/app.js`: request id, pino-http, helmet, metrics, `/v1/health`, `/v1/ready`, Swagger UI at `/docs/provider|partner|admin`, three route groups with OpenAPI request validation.
- OpenAPI 3.1: `openapi/components.yaml`, `provider.yaml`, `partner.yaml`, `admin.yaml`, webhooks included.
- Prisma schema for every table in section 6, first migration with the partial unique index and CHECK constraints.
- Docker: `Dockerfile`, `docker-compose.yml` (postgres, redis, migrate, api, worker). Both processes stop gracefully on SIGTERM.

## Test counts

| Suite       | Tests |
| ----------- | ----- |
| Unit        | 21    |
| Integration | 6     |

## Known gaps

- Seed, API keys and every endpoint come in Phase 1 onwards.
