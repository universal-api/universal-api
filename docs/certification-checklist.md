# Certification checklist for channel managers

A channel manager passes these 14 cases on the sandbox, with a `test` key and at least one
test hotel, before it gets a `live` key. Each case lists what the CM does and what must be
true afterwards. The provider guide ([integration-guide-provider.md](integration-guide-provider.md))
explains the rules behind each one.

Our staff record the run with the Admin API:

```
POST  /v1/admin/certifications                     { "providerId": "prov_...", "environment": "test" }
PATCH /v1/admin/certifications/{id}/cases/C03       { "result": "pass", "evidence": "msg_... processed; search shows 95.00" }
GET   /v1/admin/certifications/{id}
```

A run is `in_progress` while any case is `pending`, then `passed` if every case passed and
`failed` otherwise. Changing a case back to `pending` reopens the run. Every change is
audited. Useful evidence: message ids and their results (`GET /v1/admin/messages`), booking
ids and their events (`GET /v1/admin/bookings`), delivery ids (`GET /v1/admin/webhook-deliveries`).

`tools/mock-cm` passes every case; `npm run test:e2e` runs them all against it.

| Case | Scenario                                         | The CM does                                                                                                                                                        | Pass when                                                                                                                                                                                      |
| ---- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C01  | Product sync: hotel, room types, rate plans      | `PUT` the property, the full room type list and the full rate plan list (with cancellation policies, including one non-refundable plan if the hotel has one).      | Every call is 200. `GET /v1/admin/connections/{id}` shows every room type and rate plan code mapped. `GET .../status` shows the connection active.                                             |
| C02  | 365-day initial load                             | Push availability, rates and restrictions for every room type and rate plan from today for 365 days, split into messages of at most 5,000 items.                   | Every message is `processed` with no errors. The horizon (`GET .../status`) is at least 364 days ahead.                                                                                        |
| C03  | Price change on one date                         | Push a new price for one room type, rate plan and date.                                                                                                            | The message is processed. A partner search over a stay including that date shows the new nightly price for that date only; the other nights are unchanged.                                     |
| C04  | Availability change including 0                  | Push a new count for one date, then 0 for another date.                                                                                                            | Search reports the new count as `available`. A stay including the date with 0 returns no offer for that room type.                                                                             |
| C05  | Stop-sell a range, then reopen                   | Push `closed: true` for a date range, then `closed: false` for the same range in a later message.                                                                  | After the first message, stays touching the range have no offer for that rate plan; after the second, they are sellable again.                                                                 |
| C06  | Min stay, closed to arrival, closed to departure | Push `minStay: 3` on one date, `closedToArrival: true` on another and `closedToDeparture: true` on a third.                                                        | A 2-night stay starting on the min-stay date has no offer, a 3-night stay does. No offer when checking in on the CTA date. No offer when checking out on the CTD date; other stays unaffected. |
| C07  | Same messageId twice                             | Send one message, then send it again with the same `messageId` (even with a different body).                                                                       | The first answer is 202; the second is 200 with the first message's id and result. The data matches the first message only.                                                                    |
| C08  | Older message after a newer one                  | Send a message with `sentAt` T2, then a message for the same dates with an earlier `sentAt` T1.                                                                    | The older message is processed with its rows counted as skipped. Search shows the values from the T2 message.                                                                                  |
| C09  | Unknown room type code                           | Push ARI for a room type code that was never synced. Then sync it (or fix the code) and resend with a new `messageId`.                                             | The first message is `failed` with `mapping_error` listing the unknown code, and is not retried. The corrected message is `processed`.                                                         |
| C10  | New booking webhook                              | Receive `booking.created`, verify the signature, answer 2xx, then ack `create` / `confirmed` with your reservation code and push the reduced availability.         | The booking is `confirmed` with your `hotelReservationCode`. The partner receives `booking.confirmed`. Our availability for those nights equals yours after your push.                         |
| C11  | CM cannot accept                                 | Receive `booking.created` for a booking the hotel cannot take and ack `create` / `rejected` with a reason.                                                         | The booking is `rejected` with your reason. The held rooms are back in our availability. The partner receives `booking.rejected`.                                                              |
| C12  | Cancellation                                     | For a confirmed booking the partner cancels, receive `booking.cancelled` (with the penalty), ack `cancel` / `confirmed`, and push the freed availability.          | The booking is `cancelled`. The partner receives `booking.cancelled` with the penalty.                                                                                                         |
| C13  | Webhook endpoint down                            | Make your webhook endpoint answer 503 (or be unreachable) while a booking is made. Then call `GET /v1/provider/bookings?status=pending_ack` and ack what it lists. | Our deliveries show failed attempts and retries. The pull lists the booking with the webhook body; after your ack the booking is `confirmed` and no longer listed.                             |
| C14  | Hotel switched off, then on                      | `DELETE` the property, then `PUT` it again.                                                                                                                        | After the `DELETE` the hotel has no offers in search. After the `PUT` it is sellable again with the same room types, rate plans and ARI.                                                       |

Also checked during the run, without a case of their own:

- Webhook signatures are verified: a request with a wrong signature or a timestamp older than
  5 minutes is refused.
- A repeated `X-UA-Delivery-Id` is answered 2xx without acting twice.
- Acks arrive within the ack timeout (15 minutes by default).
