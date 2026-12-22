import type { Metadata } from "next"
import Link from "next/link"
import { CheckCircle2 } from "lucide-react"
import { EmptyState, PageHeader, StatusBadge } from "@/components/shared/primitives"
import { TransitionButtons } from "@/components/shared/transition-buttons"
import { adminOrderHref } from "@/lib/admin-links"
import { clientIp } from "@/lib/auth/client-ip"
import { requireUser } from "@/lib/auth/session"
import { availableActions, MAX_REFUND_TRIES, refundMachine } from "@/lib/domain/workflow"
import { recordView } from "@/lib/services/audit"
import { openRefunds } from "@/lib/services/refunds"
import { formatDateTime } from "@/lib/utils"
import { retryRefundAction } from "../actions"

export const metadata: Metadata = { title: "Refunds" }

const KIND_LABELS = { bill: "Bill", gift: "Gift order", booking: "Booking" } as const

/**
 * Refunds that haven't gone through (task 25): ones still being retried, and failed
 * ones, which wait for support. Failed ones first, oldest first within each.
 */
export default async function AdminRefundsPage() {
  const admin = await requireUser("admin")
  const refunds = await openRefunds()
  await recordView({ actor: admin, action: "refunds.list", target: { kind: "list", id: "refunds" }, details: { shown: refunds.length }, ip: await clientIp() })

  return (
    <>
      <PageHeader
        title="Refunds"
        description={`Refunds that haven't gone through. Each is tried ${MAX_REFUND_TRIES} times, then waits for you here. Before retrying, check the payment provider: if you refunded the customer another way, don't retry.`}
      />
      {refunds.length === 0 ? (
        <EmptyState icon={CheckCircle2} title="No refunds waiting" description="Every refund owed has gone through." />
      ) : (
        <div className="space-y-3">
          {refunds.map((r) => (
            <article key={`${r.kind}:${r.id}`} className="flex flex-col gap-4 rounded-xl border bg-card p-5 lg:flex-row lg:items-center">
              <div className="grid flex-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-[1.2fr_1.6fr_auto]">
                <div>
                  <p className="font-semibold">
                    {adminOrderHref(r.kind, r.id) ? (
                      <Link href={adminOrderHref(r.kind, r.id)!} className="hover:underline">
                        {r.reference}
                      </Link>
                    ) : (
                      r.reference
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {KIND_LABELS[r.kind]} · {r.customer}
                  </p>
                </div>
                <div>
                  <p className="break-words">{r.error ?? "Being tried now."}</p>
                  <p className="text-xs text-muted-foreground">
                    {r.tries} of {MAX_REFUND_TRIES} tries failed{r.updatedAt ? ` · last change ${formatDateTime(r.updatedAt)}` : ""}
                  </p>
                </div>
                <div className="sm:text-right">
                  <p className="tabular font-semibold">{r.amount}</p>
                  <StatusBadge status={r.status} />
                </div>
              </div>
              <TransitionButtons actions={availableActions(refundMachine, r.status, "admin")} run={retryRefundAction.bind(null, r.kind, r.id)} withNote />
            </article>
          ))}
        </div>
      )}
    </>
  )
}
