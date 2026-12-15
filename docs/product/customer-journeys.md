# Gift order: customer journey and exception paths

> Roadmap task 5. The single journey we launch with (see [launch-scope.md](launch-scope.md)).
> Each step lists who acts, what the system guarantees, and what happens when it goes
> wrong. Lines marked **Gap** don't work this way today. They become engineering tasks.

## Actors

- **Customer:** lives abroad and pays.
- **Recipient:** family member in Kosovo. Has no account.
- **Shop:** an approved gift vendor.
- **Support:** an admin or operator.
- **System:** the app, the payment provider and scheduled jobs.

## Happy path

```mermaid
sequenceDiagram
  actor C as Customer
  participant A as App
  participant P as Payment provider
  actor S as Shop
  actor R as Recipient
  C->>A: Choose gift, recipient, date, message
  A->>A: Quote (price + fee), create order awaiting_payment
  A->>P: Create payment (idempotency key)
  C->>P: Pay on provider-hosted page
  P-->>A: Signed webhook: payment succeeded
  A->>A: Order → paid → vendor_pending; notify shop
  S->>A: Accept
  S->>A: Out for delivery
  S->>R: Deliver gift
  S->>A: Upload photo, mark delivered
  A-->>C: Delivered + photo
```

| # | Step | Actor | System guarantees | Today |
|---|---|---|---|---|
| 1 | Register and verify email | Customer | Email verified before the first payment | **Gap:** no verification |
| 2 | Add a recipient | Customer | Owner-scoped. City is from the supported list. At most 25 per customer. | Done |
| 3 | Browse gifts | Customer | Only active products from approved shops that deliver to the recipient's city | Done |
| 4 | Fill in the order (quantity, date, message) | Customer | Date at least 1 day ahead. Message up to 500 characters. | Done. **Gap:** no shop capacity or cut-off |
| 5 | Review the total | Customer | Server-side quote with item price, quantity, fee and total. The quote is frozen on the order. | Fee and total are snapshotted. **Gap:** no quote id or pricing version |
| 6 | Pay | Customer, provider | The order is created once per idempotency key. *Paid* is set only by a verified provider event. | **Gap:** synchronous test charge, no idempotency (R2–R4) |
| 7 | Shop notified | System | Notification goes out after the commit, retried if it fails | Inline notification, no retry (R9) |
| 8 | Shop accepts | Shop | Compare-and-set transition, recorded with the shop user's id | Done (#8) |
| 9 | Out for delivery | Shop | Same as above | Done |
| 10 | Delivered with photo | Shop | At least one private photo is required before *delivered* | Photo required (#9). GPS and other metadata removed, suspicious photos flagged to support (task 26). Still stored in GridFS; **Gap:** private object storage |
| 11 | Customer sees the result | Customer | Timeline and photo visible only to the customer, the shop and support | Done |

## Exception paths

| Situation | Expected behaviour | Who is told | Today |
|---|---|---|---|
| **Payment declined** | Order goes to `payment_failed`. The customer can retry with the same order. No shop notification. | Customer | `payment_failed` exists. **Gap:** no retry of the same order |
| **Customer submits twice or refreshes** | The same idempotency key returns the same order. One charge only. | none | **Gap (R2)** |
| **Provider confirms after the customer left the page** | The webhook moves the order to paid. The return page just reads the state. | Customer, shop | **Gap (R3, R4)** |
| **Webhook arrives twice** | The provider event id is unique. The second delivery is acknowledged and ignored. | none | **Gap:** no webhooks |
| **Webhook never arrives** | A reconciliation job queries the provider for orders stuck in `awaiting_payment` for more than 15 minutes. | Support, if unresolved | **Gap** |
| **Shop doesn't accept in time** | After the acceptance deadline the order is flagged to support, who call the shop, reassign it or cancel and refund. It is never cancelled automatically. | Support, then the customer | Flagged in /admin/orders at the launch-scope deadline, which the shop also sees on the order. **Gap:** no alert to support or the shop |
| **Shop rejects** | A reason is required. A full refund goes back to the original method. | Customer | Done (#8) |
| **Customer cancels before acceptance** | Allowed. Full refund. The shop is told. | Shop | Done |
| **Customer wants to cancel after acceptance** | Only support can cancel, with a reason code and following the refund policy. | Shop, customer | Reason required (#8); support cancels from /admin/orders. **Gap:** free text, not a reason code |
| **Recipient unreachable or wrong address** | The shop raises an exception with a note. Support contacts the customer and agrees on a new date or a refund. | Support, customer | **Gap:** no exception state |
| **Gift damaged or wrong** | The customer opens a support case from the order, with photos. Support decides on a refund or replacement. | Support | **Gap:** no support cases |
| **Refund fails at the provider** | The order stays `cancelled_refund_pending`, a support case is created, and the refund retries with the same idempotency key. The customer isn't told "refunded" until it succeeds. | Support | Done (task 25): the refund stays `refund_pending` and is retried; a try with no answer is asked again with the same key. After 3 failed tries it's `refund_failed`: support is alerted and it's listed in /admin/refunds (the support case), and the customer is told it's delayed. Support retries it with a reason. |
| **Shop suspended with open orders** | Open orders go to support for reassignment or refund. The suspended shop can't act on them. | Support, customers | Done (#7). Listed under suspended vendors in /admin/vendors and flagged in /admin/orders. |
| **Product price changes after the order** | No effect. The order keeps its snapshot. | none | Done |
| **Recipient deleted after the order** | No effect. The order keeps its snapshot. | none | Done |
| **Delivery late** | If the delivery date passes without *delivered*, the order is flagged to support and the customer is updated proactively. | Support, customer | Flagged in /admin/orders (#10). **Gap:** no proactive customer update |

## Target order states (roadmap §4.2) compared with today

| Target | Today (`paymentStatus` / `fulfilmentStatus`, task 16) |
|---|---|
| `awaiting_payment` | payment `awaiting_payment` |
| `payment_failed` | payment `payment_failed` |
| `paid` → `vendor_pending` | payment `paid`, fulfilment `pending_acceptance` |
| `accepted`, `preparing` | `accepted`, `preparing`, `ready` |
| `out_for_delivery` | `dispatched` |
| `delivered` | `delivered` |
| `vendor_rejected` | `rejected` |
| `cancellation_requested` → `cancelled_refund_pending` → `cancelled_refunded` | fulfilment `cancelled`, and a refund (`refundStatus`: `refund_pending` → `refund_completed`, or `refund_failed` for support). The payment stays `paid` until the refund completes, then `refunded`. Support sees "Refund pending" or "Refund not completed" in between. There is no "cancellation requested" step: only support cancels after acceptance. |
| `exception` (fulfilment) | `exception`, raised by the shop or support with a reason and resolved by support |

## Engineering tasks this journey creates

These feed the roadmap's task list. Each one is a small PR with tests.

1. Email verification and password reset (identity).
2. Require a reason on rejection and on support cancellation; record the actor's user id on every event (tasks 15–17).
3. Require a proof photo before *delivered*.
4. Block suspended shops from their orders, and route those orders to support (R8; task 10).
5. Admin gift order view with timeline, search by reference, and cancel/refund with a reason code.
6. Idempotent order creation, payment attempts and provider webhook inbox (tasks 20–22).
7. ~~Refund state machine with a pending state, retries and support cases (task 25).~~ Done.
8. Jobs for the acceptance deadline and late delivery (task 24).
9. Feature flags that switch off bills, bookings, plans, wallets and voice notes for the pilot.
