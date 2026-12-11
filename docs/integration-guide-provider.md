# Integration guide for channel managers

The Universal API is one more sales channel for the hotels you manage. You push hotel
details, room types, rate plans and ARI (availability, rates, restrictions). We push
bookings and cancellations to your webhook, and you acknowledge them. B2B partners search
and book only from the data you pushed: we never call you to ask for prices or availability.

The full contract is OpenAPI 3.1 at `/docs/provider` (Swagger UI) and
`openapi/provider.yaml`. This guide explains the rules behind it.

## 1. Access

| Environment | Base URL                   | Keys       |
| ----------- | -------------------------- | ---------- |
| Local demo  | `http://localhost:3000/v1` | `ua_test_` |
| Sandbox     | given to you at onboarding | `ua_test_` |
| Production  | given to you at go-live    | `ua_live_` |

- We create your provider account and give you an API key and a webhook secret. The key is
  shown once; we store only its hash. Ask us for a new one if it is lost; the old one can be
  revoked at once.
- Send the key on every call: `Authorization: Bearer ua_test_...`. The key is your only
  identity. Never put your own id in a URL or body.
- `test` keys work everywhere except production; `live` keys work only in production.
- Rate limit: 1,200 requests per minute per key by default. Over the limit you get 429 with
  `Retry-After`.
- Your webhook URL must be `https` in production.

Every error has the same shape, and the `requestId` is what our support needs:

```json
{ "error": { "code": "validation_error", "message": "...", "details": {}, "requestId": "req_..." } }
```

## 2. Identifiers, dates and money

- Fields ending in `Code` (`propertyCode`, `roomTypeCode`, `ratePlanCode`) are **your**
  identifiers. Fields ending in `Id` are ours. You never need our ids.
- Dates are `YYYY-MM-DD` in the hotel's local calendar. `dateTo` is inclusive.
- Money is a decimal string with two decimals (`"80.00"`) in the rate plan's currency. Prices
  are net: partners pay exactly what you send, and add their own markup.

## 3. Connecting a hotel

1. `PUT /provider/properties/{propertyCode}`: name, country, city, currency, time zone and the
   optional address, coordinates, star rating and description. The first call creates the
   hotel (status `pending`) and your connection to it.
2. `PUT /provider/properties/{propertyCode}/room-types`: the **full list** of room types with
   occupancy limits. A room type left out of the list becomes inactive.
3. `PUT /provider/properties/{propertyCode}/rate-plans`: the **full list** of rate plans, each
   with its meal plan, currency, the room types it applies to, and its cancellation policy.
4. Push a full ARI load (section 4) for the next 365 days.
5. We activate the hotel after checking its content. From then on every active partner can
   sell it.

`GET /provider/properties/{propertyCode}/status` shows the hotel and connection status, your
ARI horizon (the last date with availability for every active room type) and the time of
your last message.

A hotel can have only one active channel manager. If another one is connected, your `PUT`
gets 409 `invalid_state`.

`DELETE /provider/properties/{propertyCode}` switches the hotel off our channel: it stops
being sellable at once. The next `PUT` of the property switches it back on with the mapping
and ARI it had.

### Cancellation policy

```json
{ "freeUntilDaysBefore": 3, "penalty": { "type": "nights", "value": 1 } }
```

Free cancellation until check-in minus `freeUntilDaysBefore` days (hotel-local date), then the
penalty: the first `value` nights (times rooms), or `value` percent of the total. A
non-refundable plan is `freeUntilDaysBefore: null` with `{ "type": "percent", "value": 100 }`.
The policy in force when a booking is made is copied onto the booking.

## 4. Pushing ARI

`POST /provider/properties/{propertyCode}/ari`

```json
{
  "messageId": "your-unique-id-123",
  "sentAt": "2027-01-15T10:00:00Z",
  "availability": [
    { "roomTypeCode": "STD-DBL", "dateFrom": "2027-02-01", "dateTo": "2027-02-28", "count": 5 }
  ],
  "rates": [
    {
      "roomTypeCode": "STD-DBL",
      "ratePlanCode": "BB-FLEX",
      "dateFrom": "2027-02-01",
      "dateTo": "2027-02-28",
      "prices": [
        { "adults": 1, "amount": "70.00" },
        { "adults": 2, "amount": "80.00" }
      ]
    }
  ],
  "restrictions": [
    {
      "roomTypeCode": "STD-DBL",
      "ratePlanCode": "BB-FLEX",
      "dateFrom": "2027-02-14",
      "dateTo": "2027-02-14",
      "minStay": 2
    }
  ]
}
```

The rules:

- **Ranges.** Each item covers `dateFrom` to `dateTo` inclusive, at most 750 days. Inside one
  message a later item wins over an earlier one for the same date.
- **Size.** At most 5,000 items per list. Split a full load into several messages.
- **Accepted, then processed.** The answer is 202 with our message id; processing is
  asynchronous. Messages for one hotel are applied one at a time, in arrival order; different
  hotels run in parallel. Poll `GET /provider/messages/{id}` if you want the result:
  `processed` with applied and skipped counts, or `failed` with an error.
- **Retries are safe.** `messageId` must be unique per channel manager. Sending the same
  `messageId` again returns 200 with the first message's result and changes nothing. Retry
  freely on timeouts.
- **Newer wins.** `sentAt` is the time your system produced the data. A stored value is only
  replaced by data with the same or a later `sentAt`, so a delayed older message never
  overwrites newer data (its rows are counted as skipped). Use your clock in UTC; `sentAt` may
  not be more than 5 minutes in the future.
- **Unknown codes.** A room type or rate plan code we were not told about fails the whole
  message with `mapping_error` listing the codes. It is not retried. Sync the product first,
  then resend (with a new `messageId`).
- **Availability** is the number of rooms you want to sell on this channel; 0 stops sales. A
  date without availability counts as 0.
- **Rates** are per room per night, one price per number of adults. A stay is only sellable
  for an adult count that has a price on every night. Children never change the price.
- **Restrictions** apply per room type and rate plan. Fields you leave out keep their stored
  value; `maxStay: null` clears the maximum. `closed` stops sales for the night.
  `closedToArrival` is checked on the check-in date, `closedToDeparture` on the check-out date,
  and `minStay`/`maxStay` on the check-in date only.
- **Horizon.** Keep at least 360 days ahead loaded. We alert our support when your horizon is
  shorter or when we have had no message for 24 hours.

## 5. Bookings

### 5.1 You receive `booking.created`

When a partner books, we take the rooms off our copy of availability at once (a soft hold) and
send you a signed webhook:

```json
{
  "event": "booking.created",
  "bookingId": "bk_...",
  "propertyCode": "HOTEL-A-TBS",
  "checkIn": "2027-02-10",
  "checkOut": "2027-02-12",
  "rooms": [
    {
      "roomTypeCode": "STD-DBL",
      "ratePlanCode": "BB-FLEX",
      "adults": 2,
      "childAges": [],
      "guestName": "Nino Beridze",
      "nightlyPrices": [
        { "date": "2027-02-10", "amount": "80.00" },
        { "date": "2027-02-11", "amount": "80.00" }
      ]
    }
  ],
  "total": { "amount": "160.00", "currency": "USD" },
  "cancellationPolicy": { "freeUntilDaysBefore": 3, "penalty": { "type": "nights", "value": 1 } },
  "specialRequests": null,
  "partner": { "name": "...", "legalName": "...", "taxId": "...", "billingEmail": "..." },
  "partnerReference": "PARTNER-REF-77",
  "payment": { "type": "invoice_partner" },
  "createdAt": "2027-01-15T10:00:00.000Z"
}
```

No card or payment data ever passes through us: the hotel invoices the partner, using the
partner billing details in the event.

### 5.2 You acknowledge it

`POST /provider/bookings/{bookingId}/ack`

```json
{ "type": "create", "result": "confirmed", "reservationCode": "YOUR-RES-1001" }
{ "type": "create", "result": "rejected", "reason": "No rooms left" }
```

- Acknowledge within **15 minutes** (your account's ack timeout). Past it our support is
  alerted; the booking stays pending until you answer.
- Confirming needs your `reservationCode`. Rejecting gives the held rooms back.
- After confirming, **push the new availability** for those nights as you normally would. Our
  soft hold lasts until your next push replaces it.
- The same ack twice is a no-op (200). A conflicting ack (confirming after rejecting, or a
  different reservation code) is 409 `invalid_state`.

### 5.3 Cancellations

A partner can cancel a confirmed booking. We compute the penalty with the copied policy and
the hotel's local date, and send `booking.cancelled`:

```json
{
  "event": "booking.cancelled",
  "bookingId": "bk_...",
  "propertyCode": "HOTEL-A-TBS",
  "hotelReservationCode": "YOUR-RES-1001",
  "checkIn": "2027-02-10",
  "checkOut": "2027-02-12",
  "penalty": { "amount": "80.00", "currency": "USD" },
  "partnerReference": "PARTNER-REF-77",
  "requestedAt": "2027-02-01T09:30:00.000Z"
}
```

Acknowledge with `{ "type": "cancel", "result": "confirmed" }`, then push the freed
availability (we do not add the rooms back ourselves). If the hotel cannot cancel, answer
`{ "type": "cancel", "result": "rejected", "reason": "..." }`: the booking stays confirmed.

### 5.4 Resync requests

Our support can send `resync.requested` `{ "event", "propertyCode", "requestedAt" }`. Answer by
sending the product (`PUT` calls) and a full ARI load for that hotel.

## 6. Webhooks

Every webhook is a `POST` of JSON to your webhook URL with these headers:

| Header             | Value                                                        |
| ------------------ | ------------------------------------------------------------ |
| `X-UA-Event`       | `booking.created`, `booking.cancelled` or `resync.requested` |
| `X-UA-Delivery-Id` | Stable id of this delivery; the same on every retry          |
| `X-UA-Signature`   | `t=<unix seconds>,v1=<hex HMAC-SHA256>`                      |

**Verify every request.** The signature is HMAC-SHA256 of `"<t>.<raw body>"` with your webhook
secret. Compute it over the raw bytes before parsing JSON, compare in constant time, and
refuse timestamps more than 5 minutes away from your clock:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyUaSignature(secret, header, rawBody, toleranceSeconds = 300) {
  const parts = Object.fromEntries(
    String(header ?? '')
      .split(',')
      .map((part) => part.split('=', 2)),
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/.test(parts.v1 ?? '')) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return timingSafeEqual(expected, Buffer.from(parts.v1, 'hex'));
}
```

**Answer fast, work later.** Return any 2xx as soon as the request is verified and stored, then
process it and send the ack separately. Anything else (non-2xx, a redirect, no answer within
10 seconds) counts as a failure.

**Dedupe on `X-UA-Delivery-Id`.** You may receive the same delivery more than once. Keep the
ids you have processed and answer 200 to repeats without acting again.

**Retries.** Failed deliveries are retried after 10 s, 30 s, 2 min, 10 min, 30 min, 1 h, 3 h
and 6 h. After that the delivery is marked failed and our support is alerted.

## 7. Pull fallback

If your webhook endpoint is down, nothing is lost. List what still waits for your ack:

`GET /provider/bookings?status=pending_ack`

The answer lists bookings waiting for a create ack and cancellations waiting for a cancel ack,
oldest first, each with the same body as its webhook (`event` tells which). Page with
`nextCursor`. Acknowledge each as in section 5. We recommend polling every few minutes while
your webhook endpoint is unhealthy, and once after every restart.

## 8. Sandbox and certification

Before going live you pass the 14 certification cases in
[certification-checklist.md](certification-checklist.md) on the sandbox with a `test` key. Our
staff record each case's result and evidence; when all pass, we issue your `live` key.

The repository's `tools/mock-cm` is a reference channel manager that passes every case. Read
it for working examples of product sync, ARI loads, signature checks, deduplication, acks and
the pull fallback.
