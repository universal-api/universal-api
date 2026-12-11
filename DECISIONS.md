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
