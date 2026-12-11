# Progress

| Phase                      | Status | Checks                                                                                                                |
| -------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------- |
| 0. Foundation and contract | Done   | Compose starts (migrate, api, worker, postgres, redis); `redocly lint` clean; migration applies; lint and tests green |
| 1. Access and catalog      | Done   | Integration tests for auth, scopes, rate limits, isolation and C01                                                    |
| 2. ARI pipeline            | Done   | C01-C09 pass against mock-cm over HTTP with the real worker (`npm run test:e2e`); 365-day load of 10x3 in about 3 s   |
| 3. Search                  | Done   | Partner content, ARI calendar and search tests; volume seed; p95 248 ms for 50 hotels x 14 nights (target 300)        |
| 4. Bookings and delivery   | Done   | C10-C14 and the six partner scenarios pass over HTTP with both simulators; standalone processes smoke-tested          |
| 5. Hardening and docs      | Done   | Lint, unit, integration and e2e green locally; the README demo from a clean copy passes every scenario in Compose     |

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

## Phase 3: what works

- Partner API: `GET /v1/properties` (country, city, `updatedSince`, keyset pagination), `GET /v1/properties/{id}`, `GET /v1/properties/{id}/ari` (raw calendar, at most 31 days), `GET /v1/availability` (up to 50 hotels, 1 to 30 nights, adults and children per room, 1 to 5 rooms). Hidden and unknown hotels are 404 on detail routes and silently left out of search.
- Pricing rules in one pure function shared with booking: occupancy, availability for every night, a rate for the exact adult count, closed / closed-to-arrival / closed-to-departure, arrival-night min and max stay, net price times rooms, cancellation terms (free-until date, first-nights or percentage penalty).
- Offers carry a signed offer id (HMAC-SHA256, 30 minutes) that booking will verify; search writes nothing.
- `npm run db:seed-volume`: 200 hotels x 10 room types x 3 rate plans x 365 days through the production code paths (217 s locally). `npm run bench:search` runs the API as its own process and measures over HTTP; `--explain` prints the query plans.
- `PropertyDetails` in the partner contract fixed (strict standalone schema; the `allOf` form rejected every detail field).

## Phase 4: what works

- Partner API: `POST /v1/bookings` (Idempotency-Key, signed offer, `price_changed` / `not_available`, soft hold), `GET /v1/bookings` (status and created-date filters), `GET /v1/bookings/{id}`, `POST /v1/bookings/{id}/cancel` (idempotent, hotel-local penalty).
- Provider API: `GET /v1/provider/bookings?status=pending_ack` (pull fallback, oldest first, webhook bodies), `POST /v1/provider/bookings/{id}/ack` (create and cancel, confirmed or rejected, repeat-safe).
- Admin API: `GET /v1/admin/bookings` (with ack due time), `GET /v1/admin/webhook-deliveries`, `POST /v1/admin/webhook-deliveries/{id}/retry`, `POST /v1/admin/connections/{id}/resync`; `/v1/admin/alerts` now also lists failed deliveries and ack timeouts.
- `delivery` module: transactional outbox, signed webhooks, 8-step retry schedule with a 10 s timeout, sweeper, failure alerts. `bookings` module: create, ack, cancel, queries, idempotency, states.
- Worker: delivery worker plus schedules `delivery-sweep` (30 s), `ack-timeouts` (5 min) and `idempotency-purge` (daily). Its metrics moved to `WORKER_METRICS_PORT` (9092) so api and worker can run side by side.
- `tools/mock-cm` booking desk (signature check, dedupe, acks, pull fallback) and `tools/mock-partner` (partners A and B, six scenarios, CLI); both reworked in Phase 5 to match spec section 12.
- Smoke run of the standalone processes (api, worker, mock-cm, mock-partner, fresh database, seed with local webhook URLs): all six scenarios pass through `node tools/mock-partner/cli.js scenario all`, including 12 concurrent bookings for 10 rooms (10 sold, 2 refused); no warnings or errors in any log; no guest names, keys or secrets in the api or worker logs.

## Phase 5: what works

- Certification: `POST /v1/admin/certifications`, `GET /v1/admin/certifications[/{id}]`, `PATCH /v1/admin/certifications/{id}/cases/{caseCode}`; runs start with C01-C14 pending and pass, fail or reopen from the case results; admin-only writes, audited.
- C10-C14 now match the spec exactly: C13 is "webhook endpoint down, the CM pulls and acks", C14 is "hotel switched off with DELETE, sellable again after the next property PUT". Webhook signature, replay-window and dedupe checks stay as an extra e2e case.
- Simulators per spec section 12: mock-cm ack modes `confirm`/`reject`/`never` with a delay (env or `PUT /control/ack-mode`), `[sim:reject]`, `[sim:never]`, `[sim:delay=N]` markers, `POST /control/chaos/:mode` (adds `burst` of synthetic hotels, `webhook_down`, `webhook_up`, `pull`), `GET /control/bookings`, 500-item messages, optional random updates. mock-partner: `/control/events`, `/control/scenarios/:name`, price-changed with +0.01, reject via `[sim:reject]` with availability restored, race with `available + 1` and `not_available` for the loser.
- Observability: integration tests for `/metrics` (request durations by route group, ARI, delivery and booking counters; not on the public port), Bull Board (staff Basic auth, all three queues) and unit tests for log redaction (credentials, signatures, secrets, passwords, guest names at every depth used).
- Unit tests for the booking state machine, cancellation penalties at the free-until boundary and across time zones, webhook signing and verification, and API key generation.
- `docker-compose.sim.yml` (seed, mock-cm, mock-partner), `scripts/activate-properties.js`, `generate-secrets.js --fill`, README, provider and partner integration guides, certification checklist, CI workflow (`lint`, `test`, `e2e`, and `demo`, which runs the README demo in Compose).
- The worker's metrics moved to `WORKER_METRICS_PORT` and `Retry-After` is now also sent on 409 for an idempotency key still in progress.
- Demo check: a copy of exactly the files git tracks (no `.env`, no `node_modules`), run with the README steps as its own Compose project: images built, seed, 3 hotels synced and loaded, activated, all six scenarios `PASS` (11 concurrent bookings for 10 rooms: 10 sold, 1 `not_available`); health, ready, the three Swagger pages and Bull Board (401 without login) answered; metrics counted 15 bookings and 58 delivered webhooks; no warning or error lines and no guest names, keys or secrets in the api and worker logs.

## Performance

| Measure                                                                                                                                            | Target       | Measured                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------- |
| 365-day ARI load, 10 room types x 3 rate plans (36,500 rows, 2 messages), push to processed, local Docker Postgres                                 | < 10 s       | 2.8-3.6 s (3 runs)                                             |
| Same load sent the way the mock CM now sends it (500-item messages, 11 messages after range compression)                                           | < 10 s       | 3.8 s                                                          |
| Search, 50 hotels x 14 nights, 1,500 offers (1.9 MB) per response, volume data (730k availability, 5.0M rates, 2.2M restrictions rows), one client | p95 < 300 ms | p50 150 ms, p95 248 ms, p99 289 ms (300 requests)              |
| Same search, 4 concurrent clients, one API process                                                                                                 | (no target)  | p50 406 ms, p95 524 ms; 9.6 searches/s per process (CPU-bound) |

Environment: Windows 11, Docker Desktop (8 CPUs, 8 GB), Postgres 18 with `shared_buffers=1GB` (compose setting), Node 26, API and benchmark client as separate processes.

Query plans for one search (warm, 500 room types x 14 nights; `npm run bench:search -- --explain`): availability 24 ms, rates 44 ms, restrictions 29 ms, run in parallel. Each is a Bitmap Index Scan on its search index (`availability_pkey`, `rates_search_idx`, `restrictions_search_idx`, 500 index searches), a Bitmap Heap Scan, and a sort plus GroupAggregate to one row per room type or room type + rate plan; no sequential scans.

What moved search from p95 1.77 s to 248 ms: aggregating stay rows in SQL (about 2,000 rows instead of 50,000), transferring values as `offset=value` strings instead of arrays (the array parser cost about 18 ms per request), grouping with the `"C"` collation, caching `Intl.DateTimeFormat` per time zone, computing stay nights once per search, reading the catalog in parallel with ARI, and giving Postgres enough `shared_buffers` for the working set. Covering indexes were tried and made it slower; they were not kept.

## Test counts

| Suite       | Tests |
| ----------- | ----- |
| Unit        | 52    |
| Integration | 102   |
| E2E         | 27    |

## Known gaps

- A booking whose ack never comes stays `pending` with a critical alert; there is no automatic expiry, because only the hotel knows whether it holds the reservation.
- Bookings are for one room type and rate plan (all rooms the same), as in the spec's offer model.
- The horizon and stale checks use the UTC date, not the hotel's time zone; the difference is at most one day against a 360-day threshold.
- There is no admin endpoint to move a hotel from one CM to another (link a new connection to an existing property). The 409 guard for it exists and is tested.
- The CI workflow has not run on GitHub yet: nothing has been pushed. Each job's commands were run locally (lint, unit + integration, e2e, and the Compose demo from a clean copy) and passed.
- Two-factor staff login is planned, not in the MVP (spec section 11).
- Alerts are log lines plus `GET /v1/admin/alerts`; nothing pages anyone yet.
- One API process serves about 10 searches/s of the largest size (50 hotels, 1,500 offers); more throughput needs more api replicas (the api is stateless).
