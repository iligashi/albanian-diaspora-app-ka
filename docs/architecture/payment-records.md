# Payment records and reconciliation

How the app knows whether money moved, and how it checks that orders agree (roadmap DC-01). The order machines themselves are in [state-machines.md](state-machines.md); this page covers the records underneath them.

## What decides whether an order is paid

The **payment attempt** (`PaymentAttempt`, `lib/models.ts`) is the source of truth for a payment's outcome. The ledger and the order follow from it, in this order:

1. The attempt is written as `pending` **before** the provider is called, with an idempotency key the provider receives, so a retry can't charge twice.
2. The provider's answer is stored on the attempt (`settleAttempt` in `lib/services/core.ts`). The update only applies while the attempt is still `pending` or `unknown`, so the first answer wins and a later one can't overwrite it.
3. The answer is written to the ledger (`Transaction`), at most once per attempt (unique index on `attempt`).
4. The order moves on from the answer, in the same update that adds an outbox event, through its own machine. Only the `system` actor can move an order out of `awaiting_payment` or `payment_failed`.

Only three things can give an attempt its answer:

- the server's own call to the provider, or to the wallet ledger;
- a provider notification whose signature was verified (`/api/webhooks/[provider]`);
- the scheduled job, for wallet payments, from the wallet ledger it owns.

Bills add one manual step after payment: support pays the utility and records its receipt (`paid` → `settled`). That never changes the payment itself.

**Nothing from the browser counts.** A checkout form's fields go through a zod schema that keeps only the fields it declares, so a submitted `paymentStatus`, `status`, `fulfilmentStatus`, `totalCents` or `refundStatus` is dropped. No route marks an order paid on a redirect. Tested in `lib/services/reconciliation.itest.ts` ("a client can't forge a paid order").

## Payment attempt

Terminal: `succeeded`, `failed`.

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> succeeded: provider answer, webhook or wallet ledger
  pending --> failed: provider answer, webhook or wallet ledger
  pending --> unknown: no answer after 15 minutes (scheduled job)
  unknown --> succeeded: late answer or webhook
  unknown --> failed: late answer or webhook
  succeeded --> [*]
  failed --> [*]
```

- `unknown` means nobody knows whether money moved. Support is alerted once (`alertedAt`) and checks the provider using the attempt's key. When a late answer settles it, support is told how it ended (`resolvedAlertAt`).
- Wallet attempts never become `unknown`: the scheduled job settles them from the wallet ledger, which is ours.
- A refund is its own attempt (`type: "refund"`, `refundOf`). A charge can have at most one refund in flight or done at a time (unique `openRefundFor`).

## Provider notification

Terminal: `processed`, `ignored`, `dead_letter`. `needs_review` waits for a person.

```mermaid
stateDiagram-v2
  [*] --> received: signature verified, stored once per event id
  received --> processing: claimed under a lease
  failed --> processing: claimed again after its backoff
  processing --> processed: applied, or already true
  processing --> ignored: not about a payment of ours, or a type nothing acts on
  processing --> needs_review: contradicts our records
  processing --> failed: handling threw
  processing --> dead_letter: last try failed
  processed --> [*]
  ignored --> [*]
  dead_letter --> [*]
```

- **Duplicates:** a redelivered event id is acknowledged and not handled again. Five deliveries at once are stored and written to the ledger once.
- **Out of order or contradicting:** an event that disagrees with an attempt's recorded answer (for example "failed" after "succeeded"), or with its amount, is never applied. It goes to `needs_review`, and support is alerted once. A paid order stays paid and with the shop (tested in `lib/services/webhooks.itest.ts`).
- **Stopped workers:** a worker whose lease ran out loses the event to the next one, and can't overwrite what that one recorded.

## Reconciliation

The scheduled job's `reconciliation` step (`reconcileOrders` in `lib/services/reconciliation.ts`) runs after the payment, outbox and booking-hold steps. It compares each recent order's status with its **successful** ledger entries, and reports each disagreement to support once. It changes nothing, because deciding which side is wrong needs a person. The ledger is the authority on money, so a fix brings the order in line with what was charged or refunded.

It checks orders created in the last 30 days and more than an hour ago, so checkouts still in flight aren't caught. The rules are in `lib/domain/reconciliation.ts`:

| Problem | Meaning |
| --- | --- |
| Paid with no charge | The order is past payment, but the ledger has no successful charge. |
| Charged but not paid | The ledger has a successful charge, but the order is still `awaiting_payment` or `payment_failed`. |
| Charged more than once | More than one successful charge for one order. |
| Charged a different amount | The one successful charge doesn't match the order's total. |
| Refund missing from the ledger | `refund_completed`, but the ledger has no successful refund. |
| Paid but never sent to the shop | A paid gift whose delivery machine never started. |

Each alert's title names the problem and the order reference, and links to the order (gift orders) or the bill history. Alerts are keyed by problem and order (`reconcile:<problem>:<kind>:<id>`), so a problem that stays unfixed isn't reported again.

## The problems page

`/admin/problems` (`lib/services/problems.ts`) is the queue for everything above that needs a person:

- orders that disagree with the ledger, worked out when the page loads, not only when the job last ran;
- payment attempts that are `unknown`, with the provider and the key to look up;
- provider notifications in `needs_review` or `dead_letter`;
- outbox events that ran out of tries (`failed`).

Refunds that didn't go through keep their own page (`/admin/refunds`); this page shows how many are waiting and links there. The admin overview shows the count of open problems.

Each problem says what to do and links to the order where there is one. Two actions, both behind step-up and written to the audit log:

- **Mark handled**, with a required note. It records who, when and why (`problemresolutions`, keyed by the problem's key) and takes the problem off the list. It changes nothing else: the fix to the order or the money is made where it belongs, for example cancelling with a refund on the order page.
- **Send to the shop**, for a paid gift whose delivery never started. It starts delivery as paying would have, records the admin and the note in the order's history, and tells the shop. It only applies while the order is still paid with no delivery step, so it can't run twice.

The **Handled** tab lists what was marked handled, newest first, with the note and who did it.

Gift orders and bookings each have an admin page (`/admin/orders/[id]`, `/admin/bookings/[id]`) with their people, ledger entries and timeline. Bills are worked on in the queue (`/admin/bills`).

## Cancelling while a payment is confirmed

An order that is still waiting for its payment can't be cancelled: only the payment's answer moves it. Once paid, cancelling and refunding are compare-and-set like every other change, so:

- a cancellation that arrives before the confirmation is refused, and one that arrives after it refunds the charge once;
- a confirmation or a failure that comes late or twice, from a slow checkout, the scheduled job or a provider notice, never reopens an order that was cancelled and refunded;
- a booking whose hold is released at the same moment its charge is confirmed still goes ahead, once.

`lib/services/payment-races.itest.ts` tests this for gifts, bookings and bills, with the two sides started together, a moment apart, and with a late write held back until the order was refunded.
