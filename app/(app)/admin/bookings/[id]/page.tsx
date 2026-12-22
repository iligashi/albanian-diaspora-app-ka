import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { DetailList, PageHeader, RefundBadge, Section, StatusBadge, Timeline } from "@/components/shared/primitives"
import { TransitionButtons } from "@/components/shared/transition-buttons"
import { clientIp } from "@/lib/auth/client-ip"
import { requireUser } from "@/lib/auth/session"
import { availableActions, bookingMachine } from "@/lib/domain/workflow"
import { viewBooking } from "@/lib/services/admin-orders"
import { formatDate, formatDateTime, humanize } from "@/lib/utils"
import { adminBookingAction } from "../../actions"
import { businessLabel, FailedRefund, ItemsAndPayment, ProofSection, refundSummary } from "../../order-parts"

export const metadata: Metadata = { title: "Booking" }

/** One booking for support. Not behind the bookings flag: existing bookings must stay visible and refundable. */
export default async function AdminBookingPage({ params }: { params: Promise<{ id: string }> }) {
  const admin = await requireUser("admin")
  const { id } = await params
  const detail = await viewBooking(admin, id, await clientIp())
  if (!detail) notFound()
  const { order: booking, customer, vendor, transactions, flaggedPhotos, events } = detail
  const actions = availableActions(bookingMachine, booking.status, "admin")

  return (
    <>
      <PageHeader
        title={booking.reference}
        description={`${booking.offeringTitle} · ${formatDate(booking.date)}, ${booking.timeSlot} (Kosovo time)`}
        back={{ href: "/admin/problems", label: "Problems" }}
        actions={
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <StatusBadge status={booking.status} className="text-sm" />
            <RefundBadge status={booking.refundStatus} completed className="text-sm" />
          </span>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-6">
          {actions.length > 0 && (
            <Section title="Support actions">
              <div className="space-y-3 p-5">
                <p className="text-sm text-muted-foreground">Cancelling refunds the customer in full and tells them your reason.</p>
                <TransitionButtons actions={actions} run={adminBookingAction.bind(null, id)} withNote />
              </div>
            </Section>
          )}
          <FailedRefund kind="booking" id={id} order={booking} />
          <Section title="Status">
            <DetailList
              items={[
                ["Booking", humanize(booking.status)],
                ["Refund", refundSummary(booking)],
                ["Placed", formatDateTime(booking.createdAt)],
              ]}
            />
          </Section>
          <Section title="People">
            <DetailList
              items={[
                ["Customer", customer ? `${customer.firstName} ${customer.lastName} · ${customer.email}` : "Deleted account"],
                ["Customer phone", customer?.phone || "Not given"],
                ["Provider", businessLabel(booking.vendorName, vendor, "Deleted provider")],
                ["Provider phone", vendor?.phone ?? "Not given"],
                ["Recipient", [booking.recipient.fullName, booking.recipient.phone].filter(Boolean).join(" · ")],
                ["Address", `${booking.recipient.addressLine}, ${booking.recipient.city}`],
                ["Customer's notes", booking.notes],
              ]}
            />
          </Section>
          <ItemsAndPayment
            title="Service and payment"
            lines={[{ key: "service", name: booking.offeringTitle, cents: booking.priceCents }]}
            feeCents={booking.feeCents}
            totalCents={booking.totalCents}
            transactions={transactions}
          />
          <ProofSection
            title="Report from the visit"
            photos={booking.proofPhotos ?? []}
            note={booking.reportNote}
            emptyText="The provider hasn't added a photo yet."
            flagged={flaggedPhotos}
          />
        </div>
        <Section title="Timeline" className="h-fit">
          <Timeline events={events} />
        </Section>
      </div>
    </>
  )
}
