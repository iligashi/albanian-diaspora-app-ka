import { AlertTriangle } from "lucide-react"
import type { AttentionReason } from "@/lib/services/admin-orders"

const LABELS: Record<AttentionReason, string> = {
  shop_suspended: "Shop suspended",
  overdue: "Past delivery date",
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
