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

## Gift order

Unpaid: `awaiting_payment`, `payment_failed`. Terminal: `delivered`, `rejected`, `cancelled`.

```mermaid
stateDiagram-v2
  [*] --> awaiting_payment
  awaiting_payment --> placed: system
  awaiting_payment --> payment_failed: system
  payment_failed --> placed: system
  placed --> accepted: vendor
  placed --> rejected: vendor (reason, refund)
  placed --> cancelled: customer (refund)
  placed --> cancelled: admin (reason, refund)
  accepted --> out_for_delivery: vendor
  accepted --> cancelled: admin (reason, refund)
  out_for_delivery --> delivered: vendor (delivery_proof)
  delivered --> [*]
  rejected --> [*]
  cancelled --> [*]
```

| From | To | Who | Button | Reason | Refund | Requires |
| --- | --- | --- | --- | --- | --- | --- |
| awaiting_payment | placed | system | — |  |  |  |
| awaiting_payment | payment_failed | system | — |  |  |  |
| payment_failed | placed | system | — |  |  |  |
| placed | accepted | vendor | Accept order |  |  |  |
| placed | rejected | vendor | Reject | yes | yes |  |
| placed | cancelled | customer | Cancel order |  | yes |  |
| placed | cancelled | admin | Cancel order | yes | yes |  |
| accepted | out_for_delivery | vendor | Out for delivery |  |  |  |
| accepted | cancelled | admin | Cancel order | yes | yes |  |
| out_for_delivery | delivered | vendor | Mark delivered |  |  | delivery_proof |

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
  confirmed --> in_progress: vendor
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
| confirmed | in_progress | vendor | Start job |  |  |  |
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
