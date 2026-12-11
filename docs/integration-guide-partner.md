# Integration guide for partners

The Universal API gives your platform one connection to every hotel on it. You search,
book and cancel through one API; the hotels' channel managers keep the data current and
confirm your bookings.

The full contract is OpenAPI 3.1 at `/docs/partner` (Swagger UI) and `openapi/partner.yaml`.

## 1. Access

- We create your partner account with your billing details (legal name, tax id, billing
  email) and give you an API key. It is shown once; ask us for a new one if it is lost.
- Send it on every call: `Authorization: Bearer ua_test_...`. `test` keys work on the local
  demo and the sandbox; `live` keys only in production.
- Your key has the scopes `partner:read` (content and search) and `partner:book` (book and
  cancel).
- Rate limit: 600 requests per minute per key by default; over it you get 429 with
  `Retry-After`.
- Optionally give us a webhook URL (https in production) and we send you booking events
  (section 6). Without one, poll your bookings.

Every error has the shape
`{ "error": { "code", "message", "details", "requestId" } }`. Quote the `requestId` to our
support.

## 2. Prices are net

Every price we show is the hotel's **net** price. We add nothing and change nothing. Your
markup is yours to add when you sell. The hotel invoices you for bookings (we never handle
payment or card data), using the billing details on your account.

Prices are decimal strings with two decimals, in the rate plan's currency
(`{ "amount": "160.00", "currency": "USD" }`). We never convert currencies.

## 3. Hotels

- `GET /properties` lists every hotel you can sell (filters: `countryCode`, `city`,
  `updatedSince`; page with `limit` and `nextCursor`). Every active hotel is visible to every
  active partner.
- `GET /properties/{propertyId}` gives the details, active room types (with occupancy limits)
  and rate plans (meal plan, currency, cancellation policy).
- `GET /properties/{propertyId}/ari?from=&to=` is the raw calendar (availability, rates and
  restrictions) for at most 31 days, if you want to cache data on your side.

Hotels that are switched off disappear from search at once and return 404 on detail calls.

## 4. Search

```
GET /availability?propertyIds=prop_a,prop_b&checkIn=2027-02-10&checkOut=2027-02-12&adults=2&childAges=4&rooms=1
```

- Up to 50 hotels per search, 1 to 30 nights, 1 to 5 rooms.
- `adults` and `childAges` are **per room**, and every room in one search has the same
  occupancy. Search again with a different occupancy for mixed rooms.
- Dates are the hotel's local calendar. A hotel whose check-in date has already passed
  locally returns no offers.
- We answer from our own database, which the channel managers keep current. A search never
  waits on a hotel system.
- Unknown or switched-off hotel ids are left out of the result without an error.

Each hotel in `properties` lists its offers, cheapest first. An offer is one room type with
one rate plan:

```json
{
  "offerId": "eyJ2Ijox...signature",
  "roomType": { "id": "rt_...", "name": "Standard Double" },
  "ratePlan": { "id": "rp_...", "name": "Bed & Breakfast, flexible", "mealPlan": "BB" },
  "available": 5,
  "rooms": 1,
  "nightlyPrices": [
    { "date": "2027-02-10", "amount": "80.00" },
    { "date": "2027-02-11", "amount": "80.00" }
  ],
  "total": { "amount": "160.00", "currency": "USD" },
  "cancellationPolicy": {
    "freeUntil": "2027-02-07",
    "penalty": { "type": "nights", "value": 1, "amount": "80.00" }
  },
  "dataUpdatedAt": "2027-01-15T09:58:12.000Z",
  "expiresAt": "2027-01-15T10:30:00.000Z"
}
```

- `total` is the price for all rooms of the stay. Children do not change the price.
- `cancellationPolicy.freeUntil` is the last hotel-local date on which cancelling is free
  (null: non-refundable). After it the penalty is `penalty.amount`.
- `offerId` is a signed token valid for 30 minutes (`expiresAt`). It holds the stay, the
  occupancy and the price; it reserves nothing.

## 5. Booking

### 5.1 Create

```
POST /bookings
Idempotency-Key: 6f1d2c4e-7b8a-4d2e-9f00-1a2b3c4d5e6f
```

```json
{
  "offerId": "eyJ2Ijox...signature",
  "expectedTotal": { "amount": "160.00", "currency": "USD" },
  "rooms": [{ "guestName": "Nino Beridze", "adults": 2, "childAges": [4] }],
  "partnerReference": "YOUR-ORDER-77",
  "specialRequests": "Late arrival"
}
```

- `rooms` must match the offer: as many rooms as searched, with the searched adults and
  child ages. One guest name per room.
- We re-check the stay and the price under a lock at the moment of booking:
  - `409 price_changed` when the total is no longer `expectedTotal`; `details.currentTotal`
    has the new total. Show it to your customer, then book again with the new expected total.
  - `409 not_available` when the stay can no longer be sold (`details.reason` and
    `details.date` say why). Search again.
  - `422 offer_expired` after 30 minutes. Search again.
- Two partners can never get the same last room: exactly as many bookings succeed as rooms
  are left.
- Success is `201` with the booking in status `pending`. The rooms are held for you while the
  hotel confirms.

### 5.2 Idempotency

Send an `Idempotency-Key` (any printable ASCII, up to 255 characters; a UUID is ideal) on
every create and cancel, and **reuse it when you retry** after a timeout or network error:

- same key, same body: you get the original answer again, with `Idempotent-Replayed: true`,
  and nothing is booked twice;
- same key, different body: `422 idempotency_mismatch`;
- same key while the first request is still running: `409` with `Retry-After: 2`.

Errors are not stored: after a 409 or 400 you can correct the request and send it with the
same key. Keys are kept for 24 hours and are separate per partner.

### 5.3 States

```
pending ──> confirmed ──> cancel_pending ──> cancelled
   │                           │
   └──> rejected               └──> confirmed (the hotel refused the cancellation)
```

- `pending`: waiting for the hotel, usually seconds, at most 15 minutes in normal operation.
- `confirmed`: `hotelReservationCode` is the hotel's own reference; give it to the guest.
- `rejected`: the hotel could not accept it (`rejectionReason`). The rooms are released.

Read a booking with `GET /bookings/{bookingId}`, or list yours with `GET /bookings`
(filters `status`, `createdFrom`, `createdTo`). You can only ever see your own bookings.

### 5.4 Cancel

```
POST /bookings/{bookingId}/cancel
Idempotency-Key: ...
{ "reason": "Trip cancelled" }
```

- Only `confirmed` bookings can be cancelled (a `pending` one gets 409 `invalid_state`; wait
  for the hotel's answer first).
- The answer is the booking in `cancel_pending` with its `penalty`, computed from the policy
  shown when you booked and today's date in the hotel's time zone: 0 up to and including
  `freeUntil`, the policy penalty after it.
- The hotel then confirms (`cancelled`) or, rarely, refuses (back to `confirmed`, penalty
  cleared).

## 6. Webhooks

If you gave us a webhook URL, we `POST` an event for each change:

| `X-UA-Event`              | When                                                |
| ------------------------- | --------------------------------------------------- |
| `booking.confirmed`       | The hotel confirmed; carries `hotelReservationCode` |
| `booking.rejected`        | The hotel rejected; carries `reason`                |
| `booking.cancelled`       | The cancellation is done; carries `penalty`         |
| `booking.cancel_rejected` | The hotel refused the cancellation                  |

```json
{
  "event": "booking.confirmed",
  "bookingId": "bk_...",
  "partnerReference": "YOUR-ORDER-77",
  "status": "confirmed",
  "hotelReservationCode": "HTL-1001",
  "reason": null,
  "penalty": null,
  "occurredAt": "2027-01-15T10:00:04.000Z"
}
```

- **Verify** `X-UA-Signature: t=<unix seconds>,v1=<hex>`: HMAC-SHA256 of `"<t>.<raw body>"`
  with your webhook secret, compared in constant time, refusing timestamps more than 5 minutes
  old. The provider guide has a ready-to-use function; `tools/mock-partner` uses the same check.
- **Dedupe** on `X-UA-Delivery-Id`: the same event can arrive twice.
- **Answer 2xx fast.** Anything else, or no answer within 10 seconds, is retried after 10 s,
  30 s, 2 min, 10 min, 30 min, 1 h, 3 h and 6 h.
- The webhook is a notification; `GET /bookings/{bookingId}` is always the truth.

## 7. Try it

`tools/mock-partner` is a reference partner. Its scenarios (`happy`, `retry-same-key`,
`price-changed`, `reject`, `race`, `isolation`) run the whole flow against the local demo; see
the README.
