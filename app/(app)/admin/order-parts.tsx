import { isSimulatedProvider } from "@/lib/domain/card-payments"
import { PHOTO_CONCERN_LABELS } from "@/lib/domain/photo-checks"
import { MAX_REFUND_TRIES, refundMachine, availableActions, type RefundStatus } from "@/lib/domain/workflow"
import { ProofGallery } from "@/components/shared/proof"
import { Section } from "@/components/shared/primitives"
import { TransitionButtons } from "@/components/shared/transition-buttons"
import { adminOrderHref } from "@/lib/admin-links"
import { formatMoney } from "@/lib/money"
import type { OrderSupport } from "@/lib/services/admin-orders"
import { formatDateTime, humanize } from "@/lib/utils"
import { retryRefundAction } from "./actions"

/** Parts the admin pages of a gift order and a booking share. */

type Refundable = { refundStatus?: RefundStatus | null; refundTries?: number | null; refundError?: string | null }

/** Shown once a refund ran out of tries: why, and the retry. */
export function FailedRefund({ kind, id, order }: { kind: "gift" | "booking"; id: string; order: Refundable }) {
  const actions = order.refundStatus ? availableActions(refundMachine, order.refundStatus, "admin") : []
  if (actions.length === 0) return null
  return (
    <Section title="Refund failed">
      <div className="space-y-3 p-5">
        <p className="text-sm text-muted-foreground">
          The refund failed {order.refundTries ?? MAX_REFUND_TRIES} times: {order.refundError ?? "no reason recorded"}. Check the payment provider first. If you refunded the
          customer another way, don&apos;t retry.
        </p>
        <TransitionButtons actions={actions} run={retryRefundAction.bind(null, kind, id)} withNote />
      </div>
    </Section>
  )
}

/** What was bought, the fee and total, then every ledger entry for the order. */
export function ItemsAndPayment({ title, lines, feeCents, totalCents, transactions }: {
  title: string
  lines: Array<{ key: string; name: string; quantity?: number; cents: number }>
  feeCents: number
  totalCents: number
  transactions: OrderSupport["transactions"]
}) {
  return (
    <Section title={title}>
      <ul className="divide-y">
        {lines.map((line) => (
          <li key={line.key} className="flex justify-between px-5 py-3 text-sm">
            <span>
              {line.name} {line.quantity !== undefined && <span className="text-muted-foreground">× {line.quantity}</span>}
            </span>
            <span className="tabular">{formatMoney(line.cents)}</span>
          </li>
        ))}
        <li className="flex justify-between px-5 py-3 text-sm text-muted-foreground">
          <span>Service fee</span>
          <span className="tabular">{formatMoney(feeCents)}</span>
        </li>
        <li className="flex justify-between px-5 py-3 text-sm font-semibold">
          <span>Total</span>
          <span className="tabular">{formatMoney(totalCents)}</span>
        </li>
      </ul>
      <div className="border-t">
        <p className="px-5 pt-3 text-xs font-medium text-muted-foreground">Money movements</p>
        {transactions.length === 0 ? (
          <p className="px-5 py-3 text-sm text-muted-foreground">None recorded.</p>
        ) : (
          <ul className="divide-y">
            {transactions.map((t) => (
              <li key={t._id.toString()} className="flex flex-wrap justify-between gap-2 px-5 py-3 text-sm">
                <span>
                  {humanize(t.type)} · {t.provider}
                  {isSimulatedProvider(t.provider) && <span className="ml-1 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">simulated, no money moved</span>}
                  {t.providerReference && <span className="ml-1 font-mono text-xs text-muted-foreground">{t.providerReference}</span>}
                  <span className="block text-xs text-muted-foreground">
                    {formatDateTime(t.createdAt)}
                    {t.status === "failed" ? ` · failed${t.failureReason ? `: ${t.failureReason}` : ""}` : ""}
                  </span>
                </span>
                <span className="tabular font-medium">
                  {t.type === "refund" ? "−" : ""}
                  {formatMoney(t.amountCents)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  )
}

/** The order's photos, and the ones the upload checks flagged (task 26). */
export function ProofSection({ title, photos, note, emptyText, flagged }: {
  title: string
  photos: React.ComponentProps<typeof ProofGallery>["photos"]
  note?: string | null
  emptyText: string
  flagged: OrderSupport["flaggedPhotos"]
}) {
  return (
    <Section title={title}>
      <ProofGallery photos={photos} note={note} emptyText={emptyText} />
      {flagged.length > 0 && (
        <ul className="space-y-2 border-t px-5 py-4 text-sm">
          {flagged.map((photo) => {
            const other = photo.similarTo && adminOrderHref(photo.similarTo.subjectKind, photo.similarTo.subjectId)
            return (
              <li key={photo._id.toString()} className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
                <a href={`/media/${photo._id}`} target="_blank" rel="noreferrer" className="font-medium underline">
                  Photo to check
                </a>
                : {photo.concerns.map((c) => PHOTO_CONCERN_LABELS[c]).join(". ")}.
                {photo.takenAt && <span className="block text-xs">Camera date: {formatDateTime(photo.takenAt)}</span>}
                {other && (
                  <a href={other} className="block text-xs underline">
                    See the other order
                  </a>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </Section>
  )
}

/** Where the refund stands, with the last failure while it's still being tried. */
export function refundSummary(order: Refundable) {
  if (!order.refundStatus) return "None owed"
  const failed = order.refundTries ? ` (${order.refundTries} of ${MAX_REFUND_TRIES} tries failed: ${order.refundError ?? "no reason recorded"})` : ""
  return `${humanize(order.refundStatus)}${order.refundStatus === "refund_pending" ? failed : ""}`
}

/** The business name the order was placed with, its current status, and its current name if it has been renamed since. */
export function businessLabel(orderedFrom: string | null | undefined, vendor: { businessName: string; status: string } | null, deleted: string) {
  if (!vendor) return orderedFrom ? `${orderedFrom} (deleted)` : deleted
  const name = orderedFrom || vendor.businessName
  const renamed = orderedFrom && orderedFrom !== vendor.businessName ? `, now "${vendor.businessName}"` : ""
  return `${name} (${humanize(vendor.status)}${renamed})`
}
