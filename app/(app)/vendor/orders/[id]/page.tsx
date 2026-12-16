import type { Metadata } from "next"
import { notFound, redirect } from "next/navigation"
import { isValidObjectId } from "mongoose"
import { ProofGallery, VoiceNote } from "@/components/shared/proof"
import { ProofUpload } from "../../proof-upload"
import { DetailList, PageHeader, Section, StatusBadge, Timeline } from "@/components/shared/primitives"
import { TransitionButtons } from "@/components/shared/transition-buttons"
import { requireUser } from "@/lib/auth/session"
import { currentDeadline, dayHasCome, DEADLINE_LABELS, formatKosovoTime, type Deadline } from "@/lib/domain/deadlines"
import { availableActions, GIFT_PROOF_STEPS, giftFulfilmentMachine, unmetGuards } from "@/lib/domain/workflow"
import { formatMoney } from "@/lib/money"
import { GiftOrder } from "@/lib/models"
import { getVendorForUser } from "@/lib/services/vendor"
import { formatDate } from "@/lib/utils"
import { vendorGiftAction } from "../../actions"

export const metadata: Metadata = { title: "Gift order" }

const LATE: Record<Deadline, string> = {
  acceptance: "The deadline to accept was",
  dispatch: "This was due out for delivery by",
  delivery: "This was due to be delivered by",
}

export default async function VendorOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser("vendor")
  const vendor = await getVendorForUser(user.id)
  if (!vendor) redirect("/vendor")
  const { id } = await params
  if (!isValidObjectId(id)) notFound()
  // Shops only ever see paid orders: fulfilment starts when the payment succeeds.
  const order = await GiftOrder.findOne({ _id: id, vendor: vendor._id, fulfilmentStatus: { $exists: true } }).lean()
  if (!order?.fulfilmentStatus) notFound()
  const step = order.fulfilmentStatus
  // The machine's guards decide which buttons show: "Out for delivery" waits for the
  // delivery day and "Mark delivered" for a photo. The server checks the same rules.
  const facts = { delivery_proof: (order.proofPhotos?.length ?? 0) > 0, delivery_day: dayHasCome(order.deliveryDate, new Date()) }
  const actions = vendor.status === "approved" ? availableActions(giftFulfilmentMachine, step, "vendor", facts) : []
  const unmet = vendor.status === "approved" ? unmetGuards(giftFulfilmentMachine, step, "vendor", facts) : []
  const needsProof = unmet.includes("delivery_proof")
  const waitsForDay = unmet.includes("delivery_day")
  const deadline = currentDeadline(order)

  return (
    <>
      <PageHeader
        title={order.reference}
        description={`Deliver by ${formatDate(order.deliveryDate)} in ${order.recipient.city}`}
        back={{ href: "/vendor/orders", label: "Gift orders" }}
        actions={<StatusBadge status={step} className="text-sm" />}
      />
      <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-6">
          {(actions.length > 0 || needsProof || waitsForDay) && (
            <Section title="Next step">
              <div className="space-y-3 p-5">
                {deadline &&
                  (deadline.by > new Date() ? (
                    <p className="text-sm text-muted-foreground">
                      {DEADLINE_LABELS[deadline.deadline]} <span className="font-medium text-foreground">{formatKosovoTime(deadline.by)}</span>. After that, support follows up with you.
                    </p>
                  ) : (
                    <p className="text-sm font-medium text-destructive">
                      {LATE[deadline.deadline]} {formatKosovoTime(deadline.by)}. Support can see it&apos;s late and may call you.
                    </p>
                  ))}
                {actions.some((a) => a.to === "exception") && (
                  <p className="text-sm text-muted-foreground">Can&apos;t deliver as planned? Report a problem and support will take it from there.</p>
                )}
                {waitsForDay && (
                  <p className="text-sm text-muted-foreground">
                    It&apos;s ready. Send it out for delivery on {formatDate(order.deliveryDate)}, the day the family chose.
                  </p>
                )}
                {needsProof && <p className="text-sm text-muted-foreground">Add a photo of the delivery below, then you can mark the order delivered.</p>}
                <TransitionButtons actions={actions} run={vendorGiftAction.bind(null, order._id.toString())} withNote />
              </div>
            </Section>
          )}
          {order.voiceNote && (
            <Section title="Voice message from the family">
              <VoiceNote id={order.voiceNote} caption="Play this to the recipient when you hand over the gift." />
            </Section>
          )}
          {step === "exception" && (
            <Section title="With support">
              <p className="p-5 text-sm text-muted-foreground">You reported a problem with this order. Support will contact you and decide the next step.</p>
            </Section>
          )}
          {(GIFT_PROOF_STEPS as readonly string[]).includes(step) && (
            <Section title="Delivery photos">
              <ProofGallery photos={order.proofPhotos ?? []} />
              {(order.proofPhotos?.length ?? 0) < 6 && <ProofUpload kind="gift" orderId={order._id.toString()} />}
            </Section>
          )}
          <Section title="Items">
            <ul className="divide-y">
              {order.items.map((i) => (
                <li key={i.product.toString()} className="flex justify-between px-5 py-3 text-sm">
                  <span>
                    {i.name} <span className="text-muted-foreground">× {i.quantity}</span>
                  </span>
                  <span className="tabular font-medium">{formatMoney(i.unitPriceCents * i.quantity)}</span>
                </li>
              ))}
              <li className="flex justify-between px-5 py-3 text-sm font-semibold">
                <span>Your payout</span>
                {/* A rejected or cancelled order was refunded: nothing is paid out for it. */}
                <span className="tabular">{step === "rejected" || step === "cancelled" ? "None, the order was refunded" : formatMoney(order.subtotalCents)}</span>
              </li>
            </ul>
          </Section>
          <Section title="Delivery">
            <DetailList
              items={[
                ["Recipient", order.recipient.fullName],
                ["Address", `${order.recipient.addressLine}, ${order.recipient.city}`],
                ["Phone", order.recipient.phone],
                ["Delivery notes", order.recipient.notes],
                ["Deliver on", formatDate(order.deliveryDate)],
                ["Card message", order.message ? <span className="whitespace-pre-line italic">“{order.message}”</span> : "No message"],
              ]}
            />
          </Section>
        </div>
        <Section title="Timeline" className="h-fit">
          <Timeline events={order.events} />
        </Section>
      </div>
    </>
  )
}
