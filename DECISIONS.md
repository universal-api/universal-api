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
