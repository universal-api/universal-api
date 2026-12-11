# Decisions

Choices the brief left open, one line each with the reason. Fixed decisions D1–D12 are in the brief and are not repeated here.

## Stack and tooling

- **Node 26 (current LTS)** in `.nvmrc` and the Dockerfile (`node:26-bookworm-slim`): the LTS line in December 2026; slim Debian so argon2's glibc prebuilds load.
- **Prisma 7.10.1 with `@prisma/adapter-pg`**: Prisma 7 no longer ships a query engine and requires a driver adapter. The adapter is Prisma's own package, so it counts as part of "Prisma" (it brings `pg` in transitively). The `prisma-client-js` generator is kept because it emits plain JS (no TypeScript, no build step).
- **`prisma` CLI is a production dependency**: the `migrate` Compose service runs `prisma migrate deploy` from the same image.
- **`prisma.config.js` loads `.env` with `process.loadEnvFile`**: Prisma 7 no longer reads `.env` itself, and Node's built-in loader avoids adding dotenv. Variables already set (Docker, CI) win.
- **npm install scripts**: npm 11 blocks them by default; only `prisma` and `@prisma/engines` are allowed. argon2 loads its shipped prebuilds, so its node-gyp rebuild is denied; the `@scarf/scarf` telemetry script is denied.
- **The migration is generated with `prisma migrate diff`, plus hand-written SQL**: the partial unique index on active connections and CHECK constraints for every enum-like column, count and amount cannot be expressed in the Prisma schema.
- **PostgreSQL 18 and Redis 8** (alpine images) in Compose; Redis runs with `noeviction` and AOF as BullMQ requires.
- **`yaml` is a dev dependency only**: Swagger UI loads the YAML files by URL and express-openapi-validator parses them itself, so production code never parses YAML.
- **Validator in `dereference` mode**: `bundle` mode produced internal `$ref`s that AJV could not resolve. None of the specs is recursive, so full dereferencing is safe.

## API contract

- **Each spec uses `servers: [{ url: /v1 }]` with full paths (`/provider/…`, `/admin/…`)**: one validator per route group then matches `req.originalUrl`, and Swagger UI "try it out" works against any host. Sandbox and production base URLs are given in the integration guides.
- **Comma lists in query strings (`propertyIds`, `childAges`) are strings with a strict pattern**, parsed in code: simpler and more predictable than `style: form, explode: false` arrays across validators and client generators.
- **`childAges` in a search is per room, like `adults`**: every room of one search has the same occupancy.
- **405 maps to 404 `not_found`**: the error table in the brief has no 405 code, and 404 leaks nothing.
- **A webhook event `booking.cancel_rejected` and an ack `cancel` + `rejected` were added**: without them a CM that cannot cancel leaves the booking in `cancel_pending` forever. The booking goes back to `confirmed` and the partner is told. This is additive, so it stays in v1 (D4).
- **`booking.created` also carries the copied `cancellationPolicy`**: the CM needs it to apply the same terms the partner saw.
- **Search results list every requested visible hotel, with an empty `offers` array when nothing matches**; unknown or invisible ids are left out, which leaks nothing.
- **All currencies have two decimals**: the database stores NUMERIC(12,2), so zero- and three-decimal currencies are out of scope.
- **Penalty `value` is a whole number (nights, or percent 0–100)**: keeps the half-up rounding exact in integer cents.

## Data model

- **Extra columns**: `bookings.provider_id` (pull fallback and alerts without a join across modules), `bookings.status_changed_at` (ack timeouts), `bookings.rejection_reason`, `booking_rooms.position`, `inbound_messages.attempts`, `updated_at` on most tables, `certification_runs.created_by`/`completed_at`.
- **`properties.updated_at` is set by the code, not `@updatedAt`**: it is bumped when room types or rate plans change too, so `updatedSince` catches every content change.
- **Admin content (`description`, `photos`, `amenities`) lives in `properties.content`**; partners see `content.description` when staff set it, otherwise the CM's description. CM pushes never overwrite staff edits.

## Errors and logging

- **Every request gets a request id in an AsyncLocalStorage context**; a pino `mixin` adds it to every log line, so domain code never passes it around.
- **Response validation errors in tests return 500 with `details.cause`** (test environment only), so a contract drift fails loudly with a readable reason.

## Access

- **Wrong-environment and revoked keys get 401; a valid key on the wrong route group, a missing scope or a suspended account get 403.**
- **`last_used_at` is throttled in memory per process and in SQL** (`WHERE last_used_at < now - 1 min`), so several api replicas do not all write.
- **Login is rate limited per client IP** (`RATE_LIMIT_LOGIN_PER_MIN`, default 20) on top of the per-key limits: there is no key before login.
- **Rate limiting fails open when Redis is down** (`passOnStoreError`): availability of the API matters more than exact limits.
- **Unknown emails are checked against a dummy argon2 hash**, so login time does not reveal which accounts exist.
- **Bull Board uses HTTP Basic auth with staff credentials** (any role), cached one minute; browsers cannot send a bearer token for a UI page. CSP is relaxed for that staff-only page only.
- **The seed revokes the previous keys of the mock accounts and issues new ones** on every run: plaintext keys are never stored, so `.env.sim` can only be rewritten with fresh keys. Seed keys are `ua_test_`, or `ua_live_` when `APP_ENV=production`.
- **`ADMIN_PASSWORD` must be at least 12 characters** (checked by the seed).

## Catalog and mapping

- **Product sync and ARI processing take the same per-property advisory lock** (`pg_advisory_xact_lock(hashtextextended(property_id))`), so a mapping change never interleaves with an ARI message for that hotel.
- **Each CM has its own property code namespace**: the same code from two CMs creates two properties. Linking a hotel to a different CM is staff work and is not in the MVP (listed in known gaps).
- **Catalog reads the connections table in exactly one place**, the visibility rule (`visiblePropertyWhere`), as a read-only relation filter so listing and pagination stay one query. All writes go through the owning module.
- **Provider code is a lowercase slug and unique**; a duplicate is 409 `invalid_state`.
- **`maxAdults` greater than `maxOccupancy` is a 400**; duplicate codes in one list are a 400.

## ARI pipeline

- **PostgreSQL is the source of truth for inbound messages; Redis only carries work.** The message row is written before the job is queued. If queueing fails the request still succeeds and the sweeper (every 30 s, for messages older than `ARI_SWEEP_AFTER_SECONDS`) queues it again. The job id is the message id, so a message is never queued twice at once.
- **A message is processed in one transaction** under the per-property advisory lock: map codes, write rows, update horizon, mark processed. The status is re-read `FOR UPDATE` inside the lock, so a duplicate job is a no-op.
- **Any unknown code fails the whole message** with `mapping_error` and nothing is written: a partly applied message would be harder for the CM to reason about than a clean failure and resend.
- **Newer wins per row using the CM's `sentAt`**, compared with `<=` so a resend with the same `sentAt` (a corrected message) applies. Rows refused by the comparison are reported as `skippedCount`.
- **Inside one message, a later item wins** for the same night; restriction items merge field by field.
- **Restriction merge happens in SQL** with explicit presence flags per field (never inferring "omitted" from `null`). The stored row is read with a `LEFT JOIN` under the property lock.
- **`sentAt` may be at most 5 minutes ahead of our clock**: a CM with a fast clock would otherwise make its own later corrections lose to newer-wins.
- **Ranges are limited to 750 days per item**, and expansion happens in memory before the bulk write (at most a few hundred thousand rows per message).
- **Transient failures retry 5 times with exponential backoff starting at 1 s**; the last failure marks the message `failed` and raises an alert. `mapping_error` and other domain errors use no retries.
- **Horizon** = the earliest of the last availability dates of the property's active room types, null if any active room type has none. Stored on the connection after each message.
- **Health alerts are computed on read** from the connections table, and logged hourly by a BullMQ job scheduler (one worker runs each tick). Stale is `critical`, short horizon is `warning`.
- **mock-cm is a separate package with no dependencies** (`node:http`, `fetch`). It holds its own "PMS" state and talks to the API only through the public Provider API with a key issued by the seed.
- **The e2e suite runs the real API on an ephemeral port and the real ARI worker in-process**, so it needs only PostgreSQL and Redis; the same simulator code runs as a container in the demo.

## Search and pricing

- **One pure function decides bookability and price** (`ari/pricing.js#evaluateStay`). Search feeds it rows read without locks; booking will feed it rows read `FOR UPDATE`, so both always agree.
- **Stay rules:** `adults` and `childAges` are per room and every room in a search is the same; children count against `maxChildren` and `maxOccupancy` but do not change the price; a rate is needed for exactly `adults` adults on every night; every night needs availability of at least `rooms`; any closed night blocks the stay; closed-to-arrival is checked on the check-in date and closed-to-departure on the check-out date; `minStay`/`maxStay` come from the arrival night only. A missing restriction row means open. A missing availability row means 0.
- **Stays are 1 to 30 nights.** Check-in must be today or later in the hotel's time zone; a hotel whose check-in has passed is returned with no offers rather than an error, because one search covers hotels in different time zones.
- **Search reads with three range queries in total** (availability, rates for one adult count, restrictions) for every room type of every requested hotel, aggregated in SQL to one row per room type or room type + rate plan and run in parallel with the catalog read. Restrictions are reduced in SQL to what the rules read (first closed night, the arrival night's CTA and stay limits, the check-out date's CTD). The pricing loop runs in memory. Nothing is cached: partners read our database directly (D6), so a CM change shows in the next search.
- **Compose gives Postgres `shared_buffers=1GB`**: with the default 128 MB the volume data's working set does not fit and search latency doubles. Production sizing belongs to the database host.
- **Offers are sorted by total, cheapest first, within each hotel**, and hotels keep the order of `propertyIds`. Unknown and hidden ids are left out silently, so a partner cannot probe which ids exist.
- **Each offer is priced in its rate plan's currency**; the hotel's `currency` field is its main currency. No conversion (D9).
- **Cancellation terms are quoted with the offer**: `freeUntil` is check-in minus `freeUntilDaysBefore` days as a hotel-local date (null for non-refundable); the penalty amount is the first N nights times rooms, or a percentage of the total rounded half up, capped at the total.
- **Offer ids are signed tokens, not database rows**: base64url JSON (property, room type, rate plan, stay, occupancy, rooms, total, currency, expiry) plus HMAC-SHA256 with `OFFER_SIGNING_KEY`, valid `OFFER_TTL_MINUTES` (30). Search writes nothing. A forged or malformed token is 400; an expired one is 422 `offer_expired`. Rotating the key invalidates open offers, which only costs a new search.
- **`PropertyDetails` is a standalone schema** rather than `allOf` on `PropertySummary`: with `additionalProperties: false` on the summary, `allOf` rejects every detail field (response validation caught it).
- **Scripts may import `src/app.js`** (boundaries rule), so the benchmark can run the real app in-process.
- **`seed-volume` uses the production paths** (product sync through `mapping`, ARI through an inbound message and the processor) instead of raw inserts, so the data has the same shape, horizon and `updated_at` as real data.

## Bookings

- **One transaction per booking, locks in a fixed order:** the per-property advisory lock first, then the availability rows of the stay with `SELECT ... ORDER BY date FOR UPDATE`. ARI processing takes the same property lock, so a booking and an ARI message for one hotel never interleave and cannot deadlock. The stay is re-evaluated with `evaluateStay` on the locked rows: the same rules as search.
- **The offer is checked before any lock:** a bad signature is 400, an expired offer 422 `offer_expired`, and rooms, adults, child ages and currency must match the offer (400). The price is compared to `expectedTotal`: a difference is 409 `price_changed` with both totals, never a silent reprice. A stay that is no longer sellable is 409 `not_available` with the reason and the first failing date.
- **Soft hold:** a pending booking takes its rooms off `availability.count` at once, without touching `source_updated_at`, so the CM's next push still wins. A rejection gives the rooms back. A confirmation keeps them off until the CM pushes its own new count, which already includes the booking. A cancellation does not give rooms back by itself: the CM pushes the freed rooms. With mock-cm, our counts equal the CM's after every confirmation and cancellation (e2e check).
- **Idempotency is per partner and key, for create and cancel**, stored for 24 h (daily purge). The key covers the operation and the canonical JSON body (SHA-256): the same body replays the stored success with `Idempotent-Replayed: true`; another body is 422 `idempotency_mismatch`; a request still running is 409 with `Retry-After: 2`; a key left in progress for over 60 s (a crashed request) can be taken over. Errors are not stored, so a partner can fix the request and retry with the same key.
- **States live in `booking.states.js`:** `pending -> confirmed | rejected`, `confirmed -> cancel_pending`, `cancel_pending -> cancelled | confirmed` (the hotel refused the cancellation; the penalty is cleared). Every change writes a `booking_events` row. Acks that repeat the current outcome are 200 no-ops; conflicting acks are 409.
- **Cancellation is allowed from `confirmed` only.** Cancelling a pending booking is 409: the CM may already be confirming it, and allowing it would race the ack. Repeating a cancel on a booking already `cancel_pending` or `cancelled` returns it unchanged. The penalty uses the policy copied at booking time and today's date in the hotel's time zone.
- **Acks are due within the provider's `ackTimeoutMinutes` (default 15).** A check every 5 minutes raises `booking_ack_timeout` alerts (critical); the booking stays pending, because only the hotel knows whether it has the reservation. Support follows up from `/v1/admin/alerts`.
- **Partners must send an `Idempotency-Key` on cancel too** (the contract already declared it); a retried cancel never sends a second `booking.cancelled`.

## Webhook delivery

- **Transactional outbox:** a delivery row is written in the same transaction as the booking change, and queued after commit. A sweep every 30 s queues due deliveries whose job was lost (Redis restart, crash between commit and enqueue). Attempts claim the row with an atomic `UPDATE ... RETURNING`, so a duplicate job cannot send twice at the same moment.
- **Signing:** `X-UA-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` with the target's webhook secret, plus `X-UA-Event` and `X-UA-Delivery-Id` (stable across retries, for the receiver's dedupe). Receivers should refuse timestamps older than 5 minutes (both simulators do).
- **Retries:** any non-2xx, timeout (10 s) or network error is retried after 10 s, 30 s, 2 m, 10 m, 30 m, 1 h, 3 h, 6 h (`WEBHOOK_RETRY_SCHEDULE`), then the delivery is `failed` with a `delivery_failed` alert (critical for a CM, warning for a partner). Redirects are not followed. Support can retry a failed delivery (`POST /v1/admin/webhook-deliveries/{id}/retry`, audited), which starts the schedule again.
- **A partner without a webhook URL gets no deliveries** and polls `GET /v1/bookings/{id}`. A CM always has one (required at creation), and can also pull `GET /v1/provider/bookings?status=pending_ack`, which lists the pending events oldest first with the same bodies as the webhooks.
- **Resync:** `POST /v1/admin/connections/{id}/resync` sends a signed `resync.requested` webhook; the CM answers with a product sync and a full ARI load. There is no other way to ask a CM for data (push only, D6).
- **The worker exposes its metrics on `WORKER_METRICS_PORT` (9092)**, separate from the API's `METRICS_PORT` (9091), so both can run on one host.

## Simulators

- **mock-cm booking desk:** verifies signatures (401 on a bad one or a timestamp outside 300 s), dedupes on `X-UA-Delivery-Id`, answers 200 at once and acks afterwards over the Provider API, then pushes the new availability for the stay. Ack mode `confirm`, `reject` or `never` plus a delay, from `MOCK_CM_ACK_MODE` / `MOCK_CM_ACK_DELAY_MS` or `PUT /control/ack-mode`; a booking's `specialRequests` overrides it with `[sim:reject]`, `[sim:never]`, `[sim:delay=N]`. Chaos `webhook_down` answers 503 to every webhook and `pull` reads the pending list and acks it (C13). Manual acks with `POST /control/ack`.
- **mock-cm ARI:** messages of `MOCK_CM_MAX_ITEMS_PER_MESSAGE` items (500, as the spec asks; the API accepts up to 5,000). Chaos `burst` syncs and loads N synthetic hotels at once; the older "many concurrent updates to one hotel" check is kept as `concurrent_updates`. Optional random price, availability and stop-sell changes every `MOCK_CM_UPDATE_INTERVAL_MS`.
- **mock-partner** runs partners A and B in one process on one port, so its webhooks are `/webhooks/a` and `/webhooks/b` rather than one `/webhooks`. It uses only the Partner API (with an Idempotency-Key on every create and cancel) and runs the scenarios through `POST /control/scenarios/<name|all>` or `node cli.js scenario <name|all>`; `GET /control/events` returns the webhooks it received. Scenarios cancel what they booked, so runs repeat cleanly. `race` sends `available + 1` concurrent bookings from both partners and requires exactly `available` successes and `not_available` for the rest.
- **The simulators have no dependencies** and share no code with `src/` (ESLint forbids it); each carries its own small HTTP router and signature check.
- **E2E tests run the api and worker in-process**, on random ports against the Compose PostgreSQL and Redis, with both simulators talking to them over real HTTP and webhooks. That keeps each case debuggable and lets tests read the database. The spec's "everything in Compose" check is the CI `demo` job: it builds the images, runs `docker-compose.sim.yml` from a clean checkout and passes every partner scenario with the README steps.
- **E2E runs use a 1-second retry schedule** (`WEBHOOK_RETRY_SCHEDULE` in the e2e project env); the production schedule is tested step by step in integration.

## Operations and tooling

- **Certification runs** start with C01 to C14 `pending`; a run is `in_progress` while any case is pending, then `passed` if all passed, else `failed`. Setting a case back to `pending` reopens it. Case titles live in code (`certification/cases.js`), matching the checklist. Starting runs and recording results is admin-only; support can read. The run row is locked while a case is recorded, so concurrent updates agree on the run status.
- **`docker-compose.sim.yml` adds a one-shot `seed` service** that writes the simulators' keys to a shared volume; the simulators read it with `node --env-file`. Every `up` reissues the test keys, so the simulators always start with valid ones. The simulators run on the plain Node image with their folders mounted read-only; they need no build.
- **Hotel activation stays a staff action** (D8 says active hotels are visible; activation is how a hotel becomes active). For the demo and operations, `scripts/activate-properties.js` does the same as the admin endpoint, audited as `system:cli`.
- **`generate-secrets.js --fill .env`** fills the three empty secret lines in place and never overwrites a set value; appending would leave duplicate keys whose precedence differs between parsers.
- **`Retry-After` is sent with any error that carries `retryAfterSeconds`**: rate limits (429) and idempotency keys still in progress (409).
- **The Compose project is named `universal-api`**, so every clone on one machine shares containers and volumes. Use `COMPOSE_PROJECT_NAME` to run a second copy side by side.
