import { billMachine, bookingMachine, giftMachine, type Machine } from "./workflow"

/**
 * Renders docs/architecture/state-machines.md from the machines themselves, so the
 * documentation can't drift from the code. `npm run docs:state-machines` rewrites
 * the file; a unit test fails when it is out of date.
 */
export function stateMachinesDoc() {
  const sections = [giftMachine, bookingMachine, billMachine].map((m) => section(m as Machine<string>))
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

Unpaid: ${machine.unpaid.map((s) => `\`${s}\``).join(", ")}. Terminal: ${machine.terminal.map((s) => `\`${s}\``).join(", ")}.

\`\`\`mermaid
${lines.join("\n")}
\`\`\`

| From | To | Who | Button | Reason | Refund | Requires |
| --- | --- | --- | --- | --- | --- | --- |
${rows.join("\n")}`
}
