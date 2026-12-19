import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { ProofGallery, VoiceNote } from "@/components/shared/proof"
import { DetailList, GiftStatusBadges, PageHeader, Section, Timeline } from "@/components/shared/primitives"
import { TransitionButtons } from "@/components/shared/transition-buttons"
import { clientIp } from "@/lib/auth/client-ip"
import { requireUser } from "@/lib/auth/session"
import { isSimulatedProvider } from "@/lib/domain/card-payments"
import { currentDeadline, DEADLINE_LABELS, formatKosovoTime } from "@/lib/domain/deadlines"
import { PHOTO_CONCERN_LABELS } from "@/lib/domain/photo-checks"
import { availableActions, giftFulfilmentMachine, MAX_REFUND_TRIES, refundMachine, type RefundStatus } from "@/lib/domain/workflow"
import { formatMoney } from "@/lib/money"
import { viewGiftOrder } from "@/lib/services/admin-orders"
import { formatDate, formatDateTime, humanize } from "@/lib/utils"
import { adminGiftAction, retryRefundAction } from "../../actions"
import { AttentionBadge } from "../attention"

export const metadata: Metadata = { title: "Gift order" }

export default async function AdminOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const admin = await requireUser("admin")
  const { id } = await params
  const detail = await viewGiftOrder(admin, id, await clientIp())
  if (!detail) notFound()
  const { order, customer, vendor, transactions, flaggedPhotos, attention, events } = detail
  const actions = order.fulfilmentStatus ? availableActions(giftFulfilmentMachine, order.fulfilmentStatus, "admin") : []
  const refundActions = order.refundStatus ? availableActions(refundMachine, order.refundStatus, "admin") : []
  const deadline = currentDeadline(order)

  return (
    <>
      <PageHeader
        title={order.reference}
        description={`Placed ${formatDateTime(order.createdAt)} · deliver by ${formatDate(order.deliveryDate)}`}
        back={{ href: "/admin/orders", label: "Gift orders" }}
        actions={
          <div className="flex items-center gap-2">
            {attention && <AttentionBadge reason={attention} />}
            <GiftStatusBadges order={order} className="text-sm" />
          </div>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-6">
          {actions.length > 0 && (
            <Section title="Support actions">
              <div className="space-y-3 p-5">
                <p className="text-sm text-muted-foreground">
                  {order.fulfilmentStatus === "exception"
                    ? "A problem was reported. Put the order back on track, confirm it delivered (say how you know, as there is no photo), or cancel it."
                    : "Cancelling refunds the customer in full and tells them your reason."}
                </p>
                <TransitionButtons actions={actions} run={adminGiftAction.bind(null, order._id.toString())} withNote />
              </div>
            </Section>
          )}
          {!order.fulfilmentStatus && order.paymentStatus === "paid" && (
            <Section title="Not sent to the shop">
              <p className="p-5 text-sm text-muted-foreground">
                This order is paid but its delivery never started, so the shop can&apos;t see it. Check the charge, then send it to the shop from{" "}
                <Link href="/admin/problems" className="font-medium text-primary hover:underline">
                  Problems
                </Link>
                .
              </p>
            </Section>
          )}
          {refundActions.length > 0 && (
            <Section title="Refund failed">
              <div className="space-y-3 p-5">
                <p className="text-sm text-muted-foreground">
                  The refund failed {order.refundTries ?? MAX_REFUND_TRIES} times: {order.refundError ?? "no reason recorded"}. Check the payment provider first. If you
                  refunded the customer another way, don&apos;t retry.
                </p>
                <TransitionButtons actions={refundActions} run={retryRefundAction.bind(null, "gift", order._id.toString())} withNote />
              </div>
            </Section>
          )}
          <Section title="Status">
            <DetailList
              items={[
                ["Payment", humanize(order.paymentStatus)],
                ["Delivery step", order.fulfilmentStatus ? humanize(order.fulfilmentStatus) : order.paymentStatus === "paid" ? "Never started: the shop can't see it" : "Not started (not paid)"],
                ["Refund", refundSummary(order)],
                ["Next deadline", deadline ? `${DEADLINE_LABELS[deadline.deadline]} ${formatKosovoTime(deadline.by)}` : "None"],
                [
                  "Support alerted",
                  order.escalations?.length ? order.escalations.map((e) => `${humanize(e.deadline)} deadline missed, ${formatDateTime(e.at)}`).join("; ") : "Not yet",
                ],
              ]}
            />
          </Section>
          <Section title="People">
            <DetailList
              items={[
                ["Customer", customer ? `${customer.firstName} ${customer.lastName} · ${customer.email}` : "Deleted account"],
                ["Customer phone", customer?.phone || "Not given"],
                ["Shop", shopLabel(order.vendorName, vendor)],
                ["Shop phone", vendor?.phone ?? "Not given"],
                ["Recipient", [order.recipient.fullName, order.recipient.phone].filter(Boolean).join(" · ")],
                ["Address", `${order.recipient.addressLine}, ${order.recipient.city}`],
                ["Delivery notes", order.recipient.notes],
              ]}
            />
          </Section>
          <Section title="Items and payment">
            <ul className="divide-y">
              {order.items.map((i) => (
                <li key={i.product.toString()} className="flex justify-between px-5 py-3 text-sm">
                  <span>
                    {i.name} <span className="text-muted-foreground">× {i.quantity}</span>
                  </span>
                  <span className="tabular">{formatMoney(i.unitPriceCents * i.quantity)}</span>
                </li>
              ))}
              <li className="flex justify-between px-5 py-3 text-sm text-muted-foreground">
                <span>Service fee</span>
                <span className="tabular">{formatMoney(order.feeCents)}</span>
              </li>
              <li className="flex justify-between px-5 py-3 text-sm font-semibold">
                <span>Total</span>
                <span className="tabular">{formatMoney(order.totalCents)}</span>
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
                      <span className="tabular font-medium">{t.type === "refund" ? "−" : ""}{formatMoney(t.amountCents)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Section>
          <Section title="Delivery proof">
            <ProofGallery photos={order.proofPhotos ?? []} emptyText="The shop hasn't added a photo yet." />
            {flaggedPhotos.length > 0 && (
              <ul className="space-y-2 border-t px-5 py-4 text-sm">
                {flaggedPhotos.map((photo) => (
                  <li key={photo._id.toString()} className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
                    <a href={`/media/${photo._id}`} target="_blank" rel="noreferrer" className="font-medium underline">
                      Photo to check
                    </a>
                    : {photo.concerns.map((c) => PHOTO_CONCERN_LABELS[c]).join(". ")}.
                    {photo.takenAt && <span className="block text-xs">Camera date: {formatDateTime(photo.takenAt)}</span>}
                    {photo.similarTo?.subjectKind === "gift" && (
                      <a href={`/admin/orders/${photo.similarTo.subjectId}`} className="block text-xs underline">
                        See the other order
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Section>
          {order.voiceNote && (
            <Section title="Voice message">
              <VoiceNote id={order.voiceNote} caption="Recorded by the customer for the recipient." />
            </Section>
          )}
          {order.message && (
            <Section title="Card message">
              <p className="whitespace-pre-line px-5 py-4 text-sm italic">“{order.message}”</p>
            </Section>
          )}
        </div>
        <Section title="Timeline" className="h-fit">
          <Timeline events={events} />
        </Section>
      </div>
    </>
  )
}

/** Where the refund stands, with the last failure while it's still being tried. */
function refundSummary(order: { refundStatus?: RefundStatus | null; refundTries?: number | null; refundError?: string | null }) {
  if (!order.refundStatus) return "None owed"
  const failed = order.refundTries ? ` (${order.refundTries} of ${MAX_REFUND_TRIES} tries failed: ${order.refundError ?? "no reason recorded"})` : ""
  return `${humanize(order.refundStatus)}${order.refundStatus === "refund_pending" ? failed : ""}`
}

/** The shop name the order was placed with, its current status, and its current name if it has been renamed since. */
function shopLabel(orderedFrom: string | null | undefined, vendor: { businessName: string; status: string } | null) {
  if (!vendor) return orderedFrom ? `${orderedFrom} (deleted)` : "Deleted shop"
  const name = orderedFrom || vendor.businessName
  const renamed = orderedFrom && orderedFrom !== vendor.businessName ? `, now "${vendor.businessName}"` : ""
  return `${name} (${humanize(vendor.status)}${renamed})`
}
