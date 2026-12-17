import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { isValidObjectId } from "mongoose"
import { CheckCircle2 } from "lucide-react"
import { ProofGallery, VoiceNote } from "@/components/shared/proof"
import { DetailList, GiftStatusBadges, PageHeader, PriceBreakdown, Section, Timeline } from "@/components/shared/primitives"
import { ProgressSteps } from "@/components/shared/progress-steps"
import { TransitionButtons } from "@/components/shared/transition-buttons"
import { requireUser } from "@/lib/auth/session"
import { confirmationWindowEnds } from "@/lib/domain/deadlines"
import { availableActions, GIFT_STEPS, giftFulfilmentMachine, lastProgressStatus } from "@/lib/domain/workflow"
import { formatMoney } from "@/lib/money"
import { GiftOrder, Vendor } from "@/lib/models"
import { formatDate, formatDateTime, humanize } from "@/lib/utils"
import { cancelGiftOrderAction } from "../../../customer-actions"

export const metadata: Metadata = { title: "Gift order" }

export default async function GiftOrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ new?: string }> }) {
  const user = await requireUser("customer")
  const [{ id }, { new: isNew }] = await Promise.all([params, searchParams])
  if (!isValidObjectId(id)) notFound()
  const order = await GiftOrder.findOne({ _id: id, customer: user.id }).lean()
  if (!order) notFound()
  const vendor = await Vendor.findById(order.vendor).lean()
  // The name the order was placed with; the phone number is the shop's current one.
  const shopName = order.vendorName || vendor?.businessName || "Deleted shop"

  const step = order.fulfilmentStatus
  const lastProgress = lastProgressStatus(order.events, GIFT_STEPS)
  const ended = step === "rejected" || step === "cancelled" ? humanize(step) : undefined
  const actions = step ? availableActions(giftFulfilmentMachine, step, "customer") : []
  const deliveredAt = step === "delivered" ? order.events.findLast((e) => e.status === "delivered")?.at : undefined

  return (
    <>
      <PageHeader
        title={order.items.map((i) => i.name).join(", ")}
        description={`${order.reference} · for ${order.recipient.fullName}`}
        back={{ href: "/gifts/orders", label: "My orders" }}
        actions={<GiftStatusBadges order={order} className="text-sm" />}
      />

      {isNew && step === "pending_acceptance" && (
        <div className="mb-6 flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
          <CheckCircle2 className="mt-0.5 size-5 shrink-0" />
          <p>
            <strong>Order placed.</strong> {shopName} has been notified and will confirm shortly.
          </p>
        </div>
      )}

      {step === "exception" && (
        <div className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          There&apos;s a problem with this delivery. Our support team is on it and will keep you posted.
        </div>
      )}

      {step && (
        <div className="mb-6 rounded-xl border bg-card p-5">
          <ProgressSteps steps={GIFT_STEPS} status={ended || step === "exception" ? lastProgress : step} endedAs={ended} />
          {deliveredAt && (
            <p className="mt-4 text-sm text-muted-foreground">
              Something not right?{" "}
              <Link href={`/help?topic=order&ref=${encodeURIComponent(order.reference)}#contact`} className="font-medium text-primary hover:underline">
                Contact support
              </Link>{" "}
              by {formatDateTime(confirmationWindowEnds(deliveredAt))}.
            </p>
          )}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-6">
          {(order.proofPhotos?.length || step === "dispatched" || step === "delivered") && (
            <Section title="Photos from home">
              <ProofGallery photos={order.proofPhotos ?? []} emptyText="The shop can share a photo when they deliver. You'll get a notification." />
            </Section>
          )}
          {order.voiceNote && (
            <Section title="Your voice message">
              <VoiceNote id={order.voiceNote} caption="The shop plays this when they hand over the gift." />
            </Section>
          )}
          <Section title="Delivery">
            <DetailList
              items={[
                ["Recipient", order.recipient.fullName],
                ["Address", `${order.recipient.addressLine}, ${order.recipient.city}`],
                ["Phone", order.recipient.phone],
                // The shop sees these too, so the customer can check what the driver is told.
                ["Delivery notes", order.recipient.notes],
                ["Delivery date", formatDate(order.deliveryDate)],
                ["Shop", vendor ? `${shopName} · ${vendor.phone}` : shopName],
                ["Message", order.message ? <span className="whitespace-pre-line italic">“{order.message}”</span> : null],
              ]}
            />
          </Section>
          <Section title="Payment">
            <div className="space-y-4 p-5">
              <PriceBreakdown
                lines={[
                  ...order.items.map((i): [string, string] => [`${i.name} × ${i.quantity}`, formatMoney(i.unitPriceCents * i.quantity)]),
                  ["Service fee", formatMoney(order.feeCents)],
                ]}
                total={formatMoney(order.totalCents)}
              />
              {actions.length > 0 && (
                <div className="border-t pt-4">
                  <p className="mb-3 text-xs text-muted-foreground">Changed your mind? You can cancel for a full refund until the shop accepts.</p>
                  <TransitionButtons actions={actions} run={cancelGiftOrderAction.bind(null, order._id.toString())} />
                </div>
              )}
            </div>
          </Section>
        </div>
        <Section title="Timeline" className="h-fit">
          <Timeline events={order.events} />
        </Section>
      </div>
    </>
  )
}
