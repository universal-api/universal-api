# Universal API

A hotel connectivity hub. Channel managers (CMs) push hotels, room types, rate plans and ARI
(availability, rates, restrictions); B2B partners search that data and book. Bookings flow
back to the hotel's CM as signed webhooks, and the CM's acknowledgements flow back to the
partner. Partners only ever read our database, so search never waits on a hotel system.

- **Provider API** `/v1/provider/...` for channel managers (API key, `provider:write`)
- **Partner API** `/v1/...` for B2B partners (API key, `partner:read`, `partner:book`)
- **Admin API** `/v1/admin/...` for our staff (login, 15-minute JWT, `admin` or `support` role)

One modular monolith in two processes: `api` (HTTP) and `worker` (ARI processing, webhook
delivery, scheduled checks), on PostgreSQL and Redis. Contracts are OpenAPI 3.1 in `openapi/`
and are enforced at runtime.

| Document                                                                 | For                                          |
| ------------------------------------------------------------------------ | -------------------------------------------- |
| [docs/integration-guide-provider.md](docs/integration-guide-provider.md) | Channel managers                             |
| [docs/integration-guide-partner.md](docs/integration-guide-partner.md)   | Partners                                     |
| [docs/certification-checklist.md](docs/certification-checklist.md)       | The 14 cases a CM passes before going live   |
| [DECISIONS.md](DECISIONS.md)                                             | Every design choice, with the reason         |
| [PROGRESS.md](PROGRESS.md)                                               | Status, test counts, performance, known gaps |
| `/docs/provider`, `/docs/partner`, `/docs/admin`                         | Swagger UI of the running api                |

## Requirements

- Docker with Compose v2
- Node.js 26 (only to run tests, scripts and the simulators outside Docker)

## Run the demo

Everything runs in Docker: api, worker, PostgreSQL, Redis, a mock channel manager
(`tools/mock-cm`, port 4001, three hotels in Georgia) and two mock partners
(`tools/mock-partner`, port 4002).

```sh
cp .env.example .env
node scripts/generate-secrets.js --fill .env      # or paste your own three secrets into .env
docker compose -f docker-compose.yml -f docker-compose.sim.yml up -d --build
```

On start, `seed` creates the admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD`, the Mock CM and
Mock Partners A and B with fresh test keys, and hands their keys to the simulators. The mock
CM then syncs its three hotels and loads 365 days of ARI (about a minute). Follow it with
`docker compose -f docker-compose.yml -f docker-compose.sim.yml logs -f mock-cm` until you see
`initial sync done`.

New hotels wait for staff activation before partners can see them. Activate them:

```sh
docker compose exec api node scripts/activate-properties.js --pending
```

Run the partner scenarios (search, book, confirm, cancel, idempotent retry, price change,
hotel rejection, a race for the last rooms, partner isolation):

```sh
docker compose -f docker-compose.yml -f docker-compose.sim.yml exec mock-partner node cli.js scenario all
```

Each scenario prints its steps and `PASS` or `FAIL`; the command exits non-zero on a failure.

### Look around

- API docs: http://localhost:3000/docs/partner, http://localhost:3000/docs/provider,
  http://localhost:3000/docs/admin
- Staff login: `POST http://localhost:3000/v1/admin/auth/login` with `ADMIN_EMAIL` and
  `ADMIN_PASSWORD`; then `GET /v1/admin/alerts`, `/v1/admin/bookings`, `/v1/admin/messages`,
  `/v1/admin/webhook-deliveries`
- Queues: http://localhost:3000/admin/queues (HTTP Basic with the staff email and password)
- Health: `GET /v1/health` (process up), `GET /v1/ready` (database and Redis reachable)
- Metrics (Prometheus, inside the Compose network only): `api:9091/metrics`,
  `worker:9092/metrics`

### Drive the simulators

```sh
alias sim='docker compose -f docker-compose.yml -f docker-compose.sim.yml exec'

sim mock-cm node cli.js state                                  # hotels and recent messages
sim mock-cm node cli.js update HOTEL-A-TBS STD-DBL 2027-03-01 --count 0          # stop availability
sim mock-cm node cli.js update HOTEL-A-TBS STD-DBL 2027-03-01 --rate-plan BB-FLEX --price 2=95.00
sim mock-cm node cli.js chaos duplicate|out_of_order|unknown_code|concurrent_updates
sim mock-cm node cli.js chaos burst 10 60                     # 10 synthetic hotels load at once
sim mock-cm node cli.js ack-mode confirm|reject|never [DELAY_MS]
sim mock-cm node cli.js chaos webhook_down                    # answer 503 to every webhook
sim mock-cm node cli.js chaos pull                            # pull pending bookings and ack them
sim mock-cm node cli.js chaos webhook_up
sim mock-cm node cli.js bookings                              # bookings, acks and webhooks seen

sim mock-partner node cli.js scenario happy|retry-same-key|price-changed|reject|race|isolation
sim mock-partner node cli.js events a                         # webhooks partner A received
```

A booking's `specialRequests` can steer the mock CM: `[sim:reject]`, `[sim:never]`,
`[sim:delay=5000]`. Mock CM settings (env on the `mock-cm` service): `MOCK_CM_ACK_MODE`,
`MOCK_CM_ACK_DELAY_MS`, `MOCK_CM_UPDATE_INTERVAL_MS` (random price, availability and stop-sell
changes), `MOCK_CM_PULL_INTERVAL_MS`, `MOCK_CM_MAX_ITEMS_PER_MESSAGE` (default 500),
`MOCK_CM_DAYS` (default 365).

Stop with `docker compose -f docker-compose.yml -f docker-compose.sim.yml down`; add `-v` to
delete the data.

## Run without the simulators

`docker compose up -d` starts api, worker, PostgreSQL and Redis only. Seed the admin and the
mock accounts with `docker compose exec -e SIM_ENV_FILE=/tmp/sim.env api node prisma/seed.js`
(the simulators' keys go to that file inside the container).

## Develop

```sh
npm ci
cp .env.example .env && node scripts/generate-secrets.js --fill .env
docker compose up -d postgres redis
npm run db:migrate
npm run db:seed          # admin, Mock CM, Mock Partners; writes .env.sim
npm run dev              # api on :3000, restarts on change
npm run dev:worker       # worker, in a second terminal
```

To run the simulators against a local api, run the seed with local webhook URLs first
(`MOCK_CM_WEBHOOK_URL=http://localhost:4001/webhooks`,
`MOCK_PARTNER_A_WEBHOOK_URL=http://localhost:4002/webhooks/a`,
`MOCK_PARTNER_B_WEBHOOK_URL=http://localhost:4002/webhooks/b`; these apply when the accounts
are created), then:

```sh
cd tools/mock-cm && UA_BASE_URL=http://localhost:3000/v1 MOCK_CM_AUTO_SYNC=true node --env-file=../../.env.sim server.js
cd tools/mock-partner && UA_BASE_URL=http://localhost:3000/v1 node --env-file=../../.env.sim server.js
```

### Issue keys and activate hotels

```sh
npm run issue-key -- provider <providerId> test     # or partner <partnerId>, test|live
npm run activate-properties -- <propertyId>...      # or --pending
```

The key is printed once and only its hash is stored. Both scripts are audited as
`system:cli`. Staff can do the same through the Admin API.

### Tests

PostgreSQL and Redis must be running (`docker compose up -d postgres redis`). Tests use their
own database (`universal_api_test`, created and migrated automatically) and queue prefix.

```sh
npm run lint          # ESLint (with module boundaries), Prettier, Redocly
npm test              # unit + integration
npm run test:e2e      # certification cases C01-C14 and the partner scenarios, over HTTP
```

The e2e suite starts the api and the worker in-process on random ports, with both simulators
talking to them over real HTTP and webhooks.

### Performance

```sh
npm run db:seed-volume                 # 200 hotels x 10 room types x 3 rate plans x 365 days
npm run bench:search                   # 50 hotels x 14 nights over HTTP; -- --explain for plans
```

Results are in [PROGRESS.md](PROGRESS.md).

## Layout

```
src/
  app.js, server.js, worker.js    entry points
  shared/                         config, logging, errors, db, redis, queues, money, dates, crypto, metrics
  modules/                        access, catalog, mapping, partners, sync, ari, bookings,
                                  delivery, certification, audit, and the three *-api routers
openapi/                          provider.yaml, partner.yaml, admin.yaml, components.yaml
prisma/                           schema, migrations, seed
scripts/                          issue-key, activate-properties, generate-secrets, seed-volume, bench-search
tools/mock-cm, tools/mock-partner simulators (no dependencies, HTTP only)
tests/unit, tests/integration, tests/e2e
```

Modules talk to each other only through their `index.js`; ESLint enforces it.
