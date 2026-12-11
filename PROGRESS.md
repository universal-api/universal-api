# Progress

| Phase                      | Status      | Checks                                                                                                                |
| -------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------- |
| 0. Foundation and contract | Done        | Compose starts (migrate, api, worker, postgres, redis); `redocly lint` clean; migration applies; lint and tests green |
| 1. Access and catalog      | Done        | Integration tests for auth, scopes, rate limits, isolation and C01                                                    |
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

## Phase 1: what works

- `access`: API keys (32 random bytes, `ua_test_`/`ua_live_`, SHA-256 lookup, shown once, revocable, environment check, scopes, `last_used_at` at most once a minute), staff login (argon2id, 15-minute HS256 JWT), admin/support roles, per-key Redis rate limits with `Retry-After`, per-IP login limit.
- `catalog`, `mapping`, `partners`, `audit`: product sync (property upsert and reactivation, full-list room types and rate plans with deactivation, `mapping_error` for unknown codes), DELETE disconnect, status, one active connection per property (code and partial unique index), CM tenant isolation (404).
- Admin API: login, providers, partners, keys, revoke, properties list/activate/suspend/content, audit log. Every write is audited.
- Bull Board at `/admin/queues` behind staff HTTP Basic auth.
- `prisma/seed.js` (idempotent; writes `.env.sim`) and `scripts/issue-key.js`.

## Test counts

| Suite       | Tests |
| ----------- | ----- |
| Unit        | 24    |
| Integration | 35    |

## Known gaps

- ARI, search, bookings and delivery come in Phases 2 to 4.
- There is no admin endpoint to move a hotel from one CM to another (link a new connection to an existing property). The 409 guard for it exists and is tested.
