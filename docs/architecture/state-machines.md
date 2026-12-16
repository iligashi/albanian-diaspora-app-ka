<!-- Generated from lib/domain/workflow.ts by `npm run docs:state-machines`. Do not edit by hand. -->

# Order state machines

Every status change goes through `assertTransition` in [lib/domain/workflow.ts](../../lib/domain/workflow.ts), and is written by `transition()` in [lib/services/core.ts](../../lib/services/core.ts). The rules every machine follows:

- **Payment is confirmed by the system only.** An unpaid order (`awaiting_payment`, `payment_failed`) is moved only by the payment result. A button or browser redirect never marks an order paid, and a paid order never becomes unpaid again.
- **Finished orders stay finished.** Terminal states have no way out.
- **Refunds end the order.** Each refunding transition leads to a terminal state. When a shop or support triggers it, they must give a reason, and the reason is shared with the customer.
- **Guards hold before the move.** For example, a gift order can't be marked delivered without a delivery photo.
- **Changes are conditional.** The update only applies if the order is still in the status that was checked, so when two people act at once only one wins. The other gets `stale_state`.
- **Every change is recorded** as an event with `from`, `status`, `actor`, `by`, `note`, `at` and a `correlationId`. The same `correlationId` is on the ledger entry the change caused (the charge when the order is placed, the refund when it is cancelled).
- **Refusals carry a stable code:** `not_allowed`, `reason_required`, `guard_failed` or `stale_state`.

Each machine is checked for these rules when it is defined (`validateMachine`). Every (from, to, actor) combination is tested against a hand-written spec in [lib/domain/order-machines.test.ts](../../lib/domain/order-machines.test.ts).

## Gift orders: payment and fulfilment

A gift order has two statuses, each with its own machine: `paymentStatus` (what happened to the money) and `fulfilmentStatus` (what the shop is doing).

- **Fulfilment starts with payment.** The update that marks the payment `paid` also sets fulfilment to `pending_acceptance`. An unpaid order has no fulfilment status, so shops never see it.
- **Fulfilment only moves while paid.** Every fulfilment change is conditional on `paymentStatus: "paid"`.
- **Refunds are their own step.** A cancellation or rejection ends fulfilment and opens the refund (below). Only once the money is back does the system move the payment to `refunded`, in the same update that completes the refund. Until then the payment stays `paid` and support sees the refund in "Needs attention".
- **Exceptions go to support.** The shop or support can report a problem at any step from acceptance to delivery. Only support moves the order on from there: back on track, cancelled and refunded, or confirmed delivered without a photo. That last one is the authorised exception to the proof rule, and it needs a reason.

### Deadlines

All times are Kosovo time ([lib/domain/deadlines.ts](../../lib/domain/deadlines.ts)).

| Step | Deadline |
| --- | --- |
| `pending_acceptance` | Accept or reject within 12h of payment, or by 10:00 on the delivery day if that is sooner |
| `accepted`, `preparing`, `ready` | Out for delivery by 16:00 on the delivery day |
| `dispatched` | Delivered by 20:00 on the delivery day |
| `delivered` | The family can report a problem for 48h |

A missed deadline never cancels or refunds the order by itself. `escalateMissedDeadlines` (run by `/api/cron/daily`) records the missed deadline on the order once and alerts support. For a missed acceptance deadline it also reminds the shop. The order then appears in the support queue under "Needs attention", where support decides what to do.

## Refunds

A refund has its own machine, in `refundStatus` on bills, gift orders and bookings ([lib/services/refunds.ts](../../lib/services/refunds.ts)).

- **Opened by the order change, in the same update.** A transition marked *refund* (a cancellation, rejection, decline or bill refund) sets `refund_pending` and writes a `<order>.refund_pending` event to the outbox. So a refund is owed exactly when the order ended, even if everything after that update stops.
- **Tried right away, then retried.** The change tries the refund at once. A failed try is retried by the outbox worker with backoff, up to 3 tries in all. A try that got no answer is asked again with the same idempotency key, so the money moves once.
- **Completed only when the money is back.** The customer is told then, once. A gift's payment becomes `refunded` in the same update.
- **Failed when the tries run out.** Support is alerted once and the customer is told it's delayed. Nothing retries a failed refund by itself, since support may have refunded the customer another way. Support retries it from /admin/refunds, saying why, which gives it 3 more tries.

## Gift payment

Unpaid: `awaiting_payment`, `payment_failed`. Terminal: `refunded`.

```mermaid
stateDiagram-v2
  [*] --> awaiting_payment
  awaiting_payment --> paid: system
  awaiting_payment --> payment_failed: system
  payment_failed --> paid: system
  paid --> refunded: system
  refunded --> [*]
```

| From | To | Who | Button | Reason | Refund | Requires |
| --- | --- | --- | --- | --- | --- | --- |
| awaiting_payment | paid | system | — |  |  |  |
| awaiting_payment | payment_failed | system | — |  |  |  |
| payment_failed | paid | system | — |  |  |  |
| paid | refunded | system | — |  |  |  |

## Gift fulfilment

Terminal: `delivered`, `rejected`, `cancelled`.

```mermaid
stateDiagram-v2
  [*] --> pending_acceptance
  pending_acceptance --> accepted: vendor
  pending_acceptance --> rejected: vendor (reason, refund)
  pending_acceptance --> cancelled: customer (refund)
  pending_acceptance --> cancelled: admin (reason, refund)
  accepted --> preparing: vendor
  accepted --> exception: vendor, admin (reason)
  accepted --> cancelled: admin (reason, refund)
  preparing --> ready: vendor
  preparing --> exception: vendor, admin (reason)
  preparing --> cancelled: admin (reason, refund)
  ready --> dispatched: vendor (delivery_day)
  ready --> exception: vendor, admin (reason)
  ready --> cancelled: admin (reason, refund)
  dispatched --> delivered: vendor (delivery_proof)
  dispatched --> exception: vendor, admin (reason)
  exception --> preparing: admin
  exception --> dispatched: admin
  exception --> delivered: admin (reason)
  exception --> cancelled: admin (reason, refund)
  delivered --> [*]
  rejected --> [*]
  cancelled --> [*]
```

| From | To | Who | Button | Reason | Refund | Requires |
| --- | --- | --- | --- | --- | --- | --- |
| pending_acceptance | accepted | vendor | Accept order |  |  |  |
| pending_acceptance | rejected | vendor | Reject | yes | yes |  |
| pending_acceptance | cancelled | customer | Cancel order |  | yes |  |
| pending_acceptance | cancelled | admin | Cancel order | yes | yes |  |
| accepted | preparing | vendor | Start preparing |  |  |  |
| accepted | exception | vendor, admin | Report a problem | yes |  |  |
| accepted | cancelled | admin | Cancel order | yes | yes |  |
| preparing | ready | vendor | Ready for delivery |  |  |  |
| preparing | exception | vendor, admin | Report a problem | yes |  |  |
| preparing | cancelled | admin | Cancel order | yes | yes |  |
| ready | dispatched | vendor | Out for delivery |  |  | delivery_day |
| ready | exception | vendor, admin | Report a problem | yes |  |  |
| ready | cancelled | admin | Cancel order | yes | yes |  |
| dispatched | delivered | vendor | Mark delivered |  |  | delivery_proof |
| dispatched | exception | vendor, admin | Report a problem | yes |  |  |
| exception | preparing | admin | Back to preparing |  |  |  |
| exception | dispatched | admin | Back out for delivery |  |  |  |
| exception | delivered | admin | Confirm delivered | yes |  |  |
| exception | cancelled | admin | Cancel order | yes | yes |  |

## Booking

Unpaid: `awaiting_payment`, `payment_failed`. Terminal: `completed`, `declined`, `cancelled`.

```mermaid
stateDiagram-v2
  [*] --> awaiting_payment
  awaiting_payment --> requested: system
  awaiting_payment --> payment_failed: system
  payment_failed --> requested: system
  requested --> confirmed: vendor
  requested --> declined: vendor (reason, refund)
  requested --> cancelled: customer (refund)
  requested --> cancelled: admin (reason, refund)
  confirmed --> in_progress: vendor (visit_day)
  confirmed --> cancelled: customer (refund)
  confirmed --> cancelled: admin (reason, refund)
  in_progress --> completed: vendor
  in_progress --> cancelled: admin (reason, refund)
  completed --> [*]
  declined --> [*]
  cancelled --> [*]
```

| From | To | Who | Button | Reason | Refund | Requires |
| --- | --- | --- | --- | --- | --- | --- |
| awaiting_payment | requested | system | — |  |  |  |
| awaiting_payment | payment_failed | system | — |  |  |  |
| payment_failed | requested | system | — |  |  |  |
| requested | confirmed | vendor | Confirm booking |  |  |  |
| requested | declined | vendor | Decline | yes | yes |  |
| requested | cancelled | customer | Cancel booking |  | yes |  |
| requested | cancelled | admin | Cancel booking | yes | yes |  |
| confirmed | in_progress | vendor | Start job |  |  | visit_day |
| confirmed | cancelled | customer | Cancel booking |  | yes |  |
| confirmed | cancelled | admin | Cancel booking | yes | yes |  |
| in_progress | completed | vendor | Mark completed |  |  |  |
| in_progress | cancelled | admin | Cancel booking | yes | yes |  |

## Bill

Unpaid: `awaiting_payment`, `payment_failed`. Terminal: `settled`, `refunded`.

```mermaid
stateDiagram-v2
  [*] --> awaiting_payment
  awaiting_payment --> paid: system
  awaiting_payment --> payment_failed: system
  payment_failed --> paid: system
  paid --> settled: admin
  paid --> refunded: admin (reason, refund)
  settled --> [*]
  refunded --> [*]
```

| From | To | Who | Button | Reason | Refund | Requires |
| --- | --- | --- | --- | --- | --- | --- |
| awaiting_payment | paid | system | — |  |  |  |
| awaiting_payment | payment_failed | system | — |  |  |  |
| payment_failed | paid | system | — |  |  |  |
| paid | settled | admin | Mark settled |  |  |  |
| paid | refunded | admin | Refund | yes | yes |  |

## Refund

Terminal: `refund_completed`.

```mermaid
stateDiagram-v2
  [*] --> refund_pending
  refund_pending --> refund_completed: system
  refund_pending --> refund_failed: system
  refund_failed --> refund_pending: admin (reason)
  refund_completed --> [*]
```

| From | To | Who | Button | Reason | Refund | Requires |
| --- | --- | --- | --- | --- | --- | --- |
| refund_pending | refund_completed | system | — |  |  |  |
| refund_pending | refund_failed | system | — |  |  |  |
| refund_failed | refund_pending | admin | Retry refund | yes |  |  |
