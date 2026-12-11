# Progress

| Phase                      | Status      | Checks                                                                                                                |
| -------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------- |
| 0. Foundation and contract | Done        | Compose starts (migrate, api, worker, postgres, redis); `redocly lint` clean; migration applies; lint and tests green |
| 1. Access and catalog      | Done        | Integration tests for auth, scopes, rate limits, isolation and C01                                                    |
| 2. ARI pipeline            | Done        | C01-C09 pass against mock-cm over HTTP with the real worker (`npm run test:e2e`); 365-day load of 10x3 in about 3 s   |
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

## Phase 2: what works

- `POST /v1/provider/properties/{code}/ari`: 5 MB body limit (256 KB elsewhere), at most 5,000 items, ranges checked (order, at most 750 days), `sentAt` at most 5 minutes ahead. 202 with the message id; a repeated `messageId` returns 200 with the stored result. `GET /v1/provider/messages/{id}` is scoped to the CM.
- `sync` module: inbound message log in PostgreSQL (source of truth), BullMQ job per message (job id = message id), 5 attempts with exponential backoff, `failed` on the last attempt, `mapping_error` fails at once without retry, sweeper every 30 s re-queues messages older than 60 s.
- `ari` module: per-property advisory lock, codes mapped through `mapping`, ranges expanded with later-item-wins inside a message, bulk `unnest` upserts with newer-wins on `source_updated_at`, restriction presence flags (omitted fields kept, `maxStay: null` clears), applied and skipped counts, horizon (earliest of the last availability date per active room type).
- Connection health: hourly check for short horizon (`HORIZON_MIN_DAYS`) and stale connections (`STALE_CONNECTION_HOURS`), logged as alerts; `GET /v1/admin/alerts` (failed messages and connection alerts so far), `GET /v1/admin/messages`, `POST /v1/admin/messages/{id}/retry`, `GET /v1/admin/connections/{id}` with message counts.
- `tools/mock-cm`: three fixture hotels, deterministic ARI (seeded PRNG, season and weekend factors), product sync, full load split into messages of at most 5,000 items, single updates, chaos modes `duplicate`, `out_of_order`, `unknown_code`, `burst`; control API on port 4001 and a CLI (`node tools/mock-cm/cli.js`). No dependencies; talks to the Universal API only over HTTP.

## Performance

| Measure                                                                                                            | Target | Measured           |
| ------------------------------------------------------------------------------------------------------------------ | ------ | ------------------ |
| 365-day ARI load, 10 room types x 3 rate plans (36,500 rows, 2 messages), push to processed, local Docker Postgres | < 10 s | 2.8-3.6 s (3 runs) |

## Test counts

| Suite       | Tests |
| ----------- | ----- |
| Unit        | 29    |
| Integration | 58    |
| E2E         | 12    |

## Known gaps

- Search, bookings and delivery come in Phases 3 and 4. `/admin/alerts` gains delivery and ack-timeout alerts in Phase 4.
- The horizon and stale checks use the UTC date, not the hotel's time zone; the difference is at most one day against a 360-day threshold.
- There is no admin endpoint to move a hotel from one CM to another (link a new connection to an existing property). The 409 guard for it exists and is tested.
