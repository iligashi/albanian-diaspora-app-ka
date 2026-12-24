import { AlertTriangle } from "lucide-react"
import { DEADLINE_LABELS, formatKosovoTime } from "@/lib/domain/deadlines"
import type { AttentionReason, Responsibility } from "@/lib/domain/order-queues"
import type { AdminPerson } from "@/lib/services/admins"
import { cn } from "@/lib/utils"

const LABELS: Record<AttentionReason, string> = {
  not_sent: "Never sent to the shop",
  shop_suspended: "Shop suspended",
  exception: "Problem reported",
  refund_failed: "Refund not completed",
  refund_pending: "Refund pending",
  not_delivered: "Not delivered in time",
  not_dispatched: "Not out for delivery in time",
  not_accepted: "Not accepted in time",
}

export function AttentionBadge({ reason }: { reason: AttentionReason }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900 ring-1 ring-inset ring-amber-200">
      <AlertTriangle className="size-3" />
      {LABELS[reason]}
    </span>
  )
}

const TASK_LABELS: Record<Responsibility["task"], string> = { ...DEADLINE_LABELS, take: "Take by", settle: "Settle by" }

/** What has to happen next and by when, e.g. "Settle by Mon 14 Dec, 10:00 (Kosovo time)". */
export function TurnDeadline({ turn }: { turn: Responsibility }) {
  return (
    <span className={cn(turn.overdue && "font-medium text-destructive")}>
      {TASK_LABELS[turn.task]} {formatKosovoTime(turn.by)}
      {turn.overdue && ", overdue"}
    </span>
  )
}

/** Whose turn it is: the shop, or support and which admin. An admin can also be following an order that's still with the shop. */
export function TurnOwner({ turn, owner, me }: { turn: Responsibility | null; owner?: AdminPerson; me: string }) {
  const name = owner && (owner.id === me ? "you" : owner.name)
  const gone = owner && !owner.active && <span className="font-medium text-amber-700"> (can&apos;t sign in as an admin any more: give it to someone else)</span>
  if (turn?.with === "shop") {
    return (
      <span>
        The shop
        {name && ` · followed by ${name}`}
        {gone}
      </span>
    )
  }
  if (!turn && !owner) return <span>Nobody: nothing left to do</span>
  if (!owner) return <span className="font-medium text-amber-700">Support · nobody has this yet</span>
  return (
    <span>
      Support · {name}
      {gone}
    </span>
  )
}
