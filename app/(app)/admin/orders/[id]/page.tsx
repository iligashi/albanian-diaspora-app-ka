import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { VoiceNote } from "@/components/shared/proof"
import { DetailList, GiftStatusBadges, PageHeader, Section, Timeline } from "@/components/shared/primitives"
import { TransitionButtons } from "@/components/shared/transition-buttons"
import { clientIp } from "@/lib/auth/client-ip"
import { requireUser } from "@/lib/auth/session"
import { availableActions, giftFulfilmentMachine } from "@/lib/domain/workflow"
import { viewGiftOrder } from "@/lib/services/admin-orders"
import { activeAdmins } from "@/lib/services/admins"
import { formatDate, formatDateTime, humanize } from "@/lib/utils"
import { adminGiftAction } from "../../actions"
import { businessLabel, FailedRefund, ItemsAndPayment, ProofSection, refundSummary } from "../../order-parts"
import { OrderOwnerButtons } from "../../owner-buttons"
import { AttentionBadge, TurnDeadline, TurnOwner } from "../attention"

export const metadata: Metadata = { title: "Gift order" }

export default async function AdminOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const admin = await requireUser("admin")
  const { id } = await params
  const [detail, admins] = await Promise.all([viewGiftOrder(admin, id, await clientIp()), activeAdmins()])
  if (!detail) notFound()
  const { order, customer, vendor, transactions, flaggedPhotos, attention, events, owner, turn } = detail
  const actions = order.fulfilmentStatus ? availableActions(giftFulfilmentMachine, order.fulfilmentStatus, "admin") : []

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
          {(turn || (owner && order.paymentStatus === "paid" && order.fulfilmentStatus !== "delivered")) && (
            <Section title="Who has this order">
              <div className="flex flex-wrap items-center justify-between gap-3 p-5 text-sm">
                <div className="space-y-1">
                  <p>
                    <TurnOwner turn={turn} owner={owner} me={admin.id} />
                  </p>
                  {turn && (
                    <p className="text-muted-foreground">
                      <TurnDeadline turn={turn} />
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <OrderOwnerButtons orderId={order._id.toString()} ownerId={owner?.id ?? null} me={admin.id} admins={admins} />
                </div>
              </div>
            </Section>
          )}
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
          <FailedRefund kind="gift" id={order._id.toString()} order={order} />
          <Section title="Status">
            <DetailList
              items={[
                ["Payment", humanize(order.paymentStatus)],
                ["Delivery step", order.fulfilmentStatus ? humanize(order.fulfilmentStatus) : order.paymentStatus === "paid" ? "Never started: the shop can't see it" : "Not started (not paid)"],
                ["Refund", refundSummary(order)],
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
                ["Shop", businessLabel(order.vendorName, vendor, "Deleted shop")],
                ["Shop phone", vendor?.phone ?? "Not given"],
                ["Recipient", [order.recipient.fullName, order.recipient.phone].filter(Boolean).join(" · ")],
                ["Address", `${order.recipient.addressLine}, ${order.recipient.city}`],
                ["Delivery notes", order.recipient.notes],
              ]}
            />
          </Section>
          <ItemsAndPayment
            title="Items and payment"
            lines={order.items.map((i) => ({ key: i.product.toString(), name: i.name, quantity: i.quantity, cents: i.unitPriceCents * i.quantity }))}
            feeCents={order.feeCents}
            totalCents={order.totalCents}
            transactions={transactions}
          />
          <ProofSection title="Delivery proof" photos={order.proofPhotos ?? []} emptyText="The shop hasn't added a photo yet." flagged={flaggedPhotos} />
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
