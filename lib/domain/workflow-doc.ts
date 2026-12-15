import { ACCEPT_BY_LOCAL_HOUR, ACCEPT_WITHIN_HOURS, CONFIRMATION_WINDOW_HOURS, DELIVER_BY_LOCAL_HOUR, DISPATCH_BY_LOCAL_HOUR } from "./deadlines"
import { billMachine, bookingMachine, giftFulfilmentMachine, giftPaymentMachine, MAX_REFUND_TRIES, refundMachine, type Machine } from "./workflow"

/**
 * Renders docs/architecture/state-machines.md from the machines themselves, so the
 * documentation can't drift from the code. `npm run docs:state-machines` rewrites
 * the file; a unit test fails when it is out of date.
 */
export function stateMachinesDoc() {
  const sections = [giftPaymentMachine, giftFulfilmentMachine, bookingMachine, billMachine, refundMachine].map((m) => section(m as Machine<string>))
  return `<!-- Generated from lib/domain/workflow.ts by \`npm run docs:state-machines\`. Do not edit by hand. -->

# Order state machines

Every status change goes through \`assertTransition\` in [lib/domain/workflow.ts](../../lib/domain/workflow.ts), and is written by \`transition()\` in [lib/services/core.ts](../../lib/services/core.ts). The rules every machine follows:

- **Payment is confirmed by the system only.** An unpaid order (\`awaiting_payment\`, \`payment_failed\`) is moved only by the payment result. A button or browser redirect never marks an order paid, and a paid order never becomes unpaid again.
- **Finished orders stay finished.** Terminal states have no way out.
- **Refunds end the order.** Each refunding transition leads to a terminal state. When a shop or support triggers it, they must give a reason, and the reason is shared with the customer.
- **Guards hold before the move.** For example, a gift order can't be marked delivered without a delivery photo.
- **Changes are conditional.** The update only applies if the order is still in the status that was checked, so when two people act at once only one wins. The other gets \`stale_state\`.
- **Every change is recorded** as an event with \`from\`, \`status\`, \`actor\`, \`by\`, \`note\`, \`at\` and a \`correlationId\`. The same \`correlationId\` is on the ledger entry the change caused (the charge when the order is placed, the refund when it is cancelled).
- **Refusals carry a stable code:** \`not_allowed\`, \`reason_required\`, \`guard_failed\` or \`stale_state\`.

Each machine is checked for these rules when it is defined (\`validateMachine\`). Every (from, to, actor) combination is tested against a hand-written spec in [lib/domain/order-machines.test.ts](../../lib/domain/order-machines.test.ts).

## Gift orders: payment and fulfilment

A gift order has two statuses, each with its own machine: \`paymentStatus\` (what happened to the money) and \`fulfilmentStatus\` (what the shop is doing).

- **Fulfilment starts with payment.** The update that marks the payment \`paid\` also sets fulfilment to \`pending_acceptance\`. An unpaid order has no fulfilment status, so shops never see it.
- **Fulfilment only moves while paid.** Every fulfilment change is conditional on \`paymentStatus: "paid"\`.
- **Refunds are their own step.** A cancellation or rejection ends fulfilment and opens the refund (below). Only once the money is back does the system move the payment to \`refunded\`, in the same update that completes the refund. Until then the payment stays \`paid\` and support sees the refund in "Needs attention".
- **Exceptions go to support.** The shop or support can report a problem at any step from acceptance to delivery. Only support moves the order on from there: back on track, cancelled and refunded, or confirmed delivered without a photo. That last one is the authorised exception to the proof rule, and it needs a reason.

### Deadlines

All times are Kosovo time ([lib/domain/deadlines.ts](../../lib/domain/deadlines.ts)).

| Step | Deadline |
| --- | --- |
| \`pending_acceptance\` | Accept or reject within ${ACCEPT_WITHIN_HOURS}h of payment, or by ${ACCEPT_BY_LOCAL_HOUR}:00 on the delivery day if that is sooner |
| \`accepted\`, \`preparing\`, \`ready\` | Out for delivery by ${DISPATCH_BY_LOCAL_HOUR}:00 on the delivery day |
| \`dispatched\` | Delivered by ${DELIVER_BY_LOCAL_HOUR}:00 on the delivery day |
| \`delivered\` | The family can report a problem for ${CONFIRMATION_WINDOW_HOURS}h |

A missed deadline never cancels or refunds the order by itself. \`escalateMissedDeadlines\` (run by \`/api/cron/daily\`) records the missed deadline on the order once and alerts support. For a missed acceptance deadline it also reminds the shop. The order then appears in the support queue under "Needs attention", where support decides what to do.

## Refunds

A refund has its own machine, in \`refundStatus\` on bills, gift orders and bookings ([lib/services/refunds.ts](../../lib/services/refunds.ts)).

- **Opened by the order change, in the same update.** A transition marked *refund* (a cancellation, rejection, decline or bill refund) sets \`refund_pending\` and writes a \`<order>.refund_pending\` event to the outbox. So a refund is owed exactly when the order ended, even if everything after that update stops.
- **Tried right away, then retried.** The change tries the refund at once. A failed try is retried by the outbox worker with backoff, up to ${MAX_REFUND_TRIES} tries in all. A try that got no answer is asked again with the same idempotency key, so the money moves once.
- **Completed only when the money is back.** The customer is told then, once. A gift's payment becomes \`refunded\` in the same update.
- **Failed when the tries run out.** Support is alerted once and the customer is told it's delayed. Nothing retries a failed refund by itself, since support may have refunded the customer another way. Support retries it from /admin/refunds, saying why, which gives it ${MAX_REFUND_TRIES} more tries.

${sections.join("\n\n")}
`
}

function section(machine: Machine<string>) {
  const states = Object.keys(machine.transitions)
  const lines = ["stateDiagram-v2", `  [*] --> ${machine.initial}`]
  const rows: string[] = []
  for (const from of states) {
    for (const t of machine.transitions[from]) {
      const flags = [t.requiresReason && "reason", t.refunds && "refund", ...(t.requires ?? [])].filter(Boolean)
      lines.push(`  ${from} --> ${t.to}: ${t.actors.join(", ")}${flags.length ? ` (${flags.join(", ")})` : ""}`)
      rows.push(`| ${from} | ${t.to} | ${t.actors.join(", ")} | ${t.label ?? "—"} | ${t.requiresReason ? "yes" : ""} | ${t.refunds ? "yes" : ""} | ${(t.requires ?? []).join(", ")} |`)
    }
  }
  for (const s of machine.terminal) lines.push(`  ${s} --> [*]`)
  const title = machine.name[0].toUpperCase() + machine.name.slice(1)
  return `## ${title}

${machine.unpaid ? `Unpaid: ${machine.unpaid.map((s) => `\`${s}\``).join(", ")}. ` : ""}Terminal: ${machine.terminal.map((s) => `\`${s}\``).join(", ")}.

\`\`\`mermaid
${lines.join("\n")}
\`\`\`

| From | To | Who | Button | Reason | Refund | Requires |
| --- | --- | --- | --- | --- | --- | --- |
${rows.join("\n")}`
}
