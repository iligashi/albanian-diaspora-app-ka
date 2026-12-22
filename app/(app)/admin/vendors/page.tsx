import type { Metadata } from "next"
import Link from "next/link"
import { Store } from "lucide-react"
import { SubNav } from "@/components/shared/filters"
import { EmptyState, PageHeader, StatusBadge } from "@/components/shared/primitives"
import { Rating } from "@/components/shared/rating"
import { TransitionButtons, type ActionButton } from "@/components/shared/transition-buttons"
import { clientIp } from "@/lib/auth/client-ip"
import { requireUser } from "@/lib/auth/session"
import { availableActions, bookingMachine, giftFulfilmentMachine, giftOrderStatus } from "@/lib/domain/workflow"
import type { ActionState } from "@/lib/actions"
import { Booking, GiftOrder, User, Vendor } from "@/lib/models"
import { OPEN_BOOKING, OPEN_GIFT } from "@/lib/queries"
import { recordView } from "@/lib/services/audit"
import { adminBookingAction, adminGiftAction } from "../actions"
import { formatDate, humanize } from "@/lib/utils"
import { VendorStatusButtons } from "./vendor-status-buttons"

export const metadata: Metadata = { title: "Vendors" }

const VIEWS = ["pending", "approved", "suspended"] as const

export default async function AdminVendorsPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const admin = await requireUser("admin")
  const { view: raw } = await searchParams
  const view = VIEWS.includes(raw as (typeof VIEWS)[number]) ? (raw as (typeof VIEWS)[number]) : "pending"
  const vendors = await Vendor.find({ status: view }).sort({ createdAt: view === "pending" ? 1 : -1 }).lean()
  await recordView({ actor: admin, action: "vendors.list", target: { kind: "list", id: "vendors" }, details: { view, shown: vendors.length }, ip: await clientIp() })
  const owners = new Map((await User.find({ _id: { $in: vendors.map((v) => v.user) } }).select("firstName lastName email").lean()).map((u) => [u._id.toString(), u]))
  // Suspended vendors can't act on their open gift orders or bookings, so support decides on each one here.
  const vendorIds = vendors.map((v) => v._id)
  const [gifts, bookings] =
    view === "suspended"
      ? await Promise.all([
          GiftOrder.find({ vendor: { $in: vendorIds }, ...OPEN_GIFT })
            .sort({ deliveryDate: 1 })
            .select("vendor reference paymentStatus fulfilmentStatus deliveryDate recipient.fullName recipient.city")
            .lean(),
          Booking.find({ vendor: { $in: vendorIds }, status: { $in: OPEN_BOOKING } })
            .sort({ date: 1 })
            .select("vendor reference status date timeSlot offeringTitle recipient.fullName recipient.city")
            .lean(),
        ])
      : [[], []]
  const openItems: OpenItem[] = [
    ...gifts.map((o) => ({
      key: o._id.toString(),
      vendor: o.vendor.toString(),
      reference: o.reference,
      href: `/admin/orders/${o._id}`,
      status: giftOrderStatus(o),
      detail: `${o.recipient.fullName} · ${o.recipient.city} · ${formatDate(o.deliveryDate)}`,
      actions: o.fulfilmentStatus ? availableActions(giftFulfilmentMachine, o.fulfilmentStatus, "admin") : [],
      run: adminGiftAction.bind(null, o._id.toString()),
      idle: "On its way: confirm delivery with the shop",
    })),
    ...bookings.map((b) => ({
      key: b._id.toString(),
      vendor: b.vendor.toString(),
      reference: b.reference,
      href: `/admin/bookings/${b._id}`,
      status: b.status,
      detail: `${b.offeringTitle} · ${b.recipient.fullName} · ${b.recipient.city} · ${formatDate(b.date)}, ${humanize(b.timeSlot)}`,
      actions: availableActions(bookingMachine, b.status, "admin"),
      run: adminBookingAction.bind(null, b._id.toString()),
      idle: "",
    })),
  ]

  return (
    <>
      <PageHeader title="Vendors" description="Approve businesses before families can order from them." />
      <SubNav current={`/admin/vendors?view=${view}`} items={VIEWS.map((v) => ({ href: `/admin/vendors?view=${v}`, label: humanize(v) }))} />
      {vendors.length === 0 ? (
        <EmptyState icon={Store} title="No vendors here" description={view === "pending" ? "No applications waiting for review." : "Nothing in this list."} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {vendors.map((v) => {
            const owner = owners.get(v.user.toString())
            return (
              <article key={v._id.toString()} className="flex flex-col rounded-xl border bg-card p-5">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="font-semibold">{v.businessName}</h2>
                    <p className="text-xs text-muted-foreground">
                      {v.kind === "gifts" ? "Gift shop" : "Home services"} · {v.city} · applied {formatDate(v.createdAt)}
                    </p>
                  </div>
                  <StatusBadge status={v.status} />
                </div>
                {v.description && <p className="mt-3 text-sm text-muted-foreground">{v.description}</p>}
                <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">Owner</dt>
                  <dd>
                    {owner ? `${owner.firstName} ${owner.lastName} · ${owner.email}` : "—"}
                  </dd>
                  <dt className="text-muted-foreground">Phone</dt>
                  <dd>{v.phone}</dd>
                  <dt className="text-muted-foreground">Covers</dt>
                  <dd>{v.serviceCities.join(", ")}</dd>
                  {v.status === "approved" && (
                    <>
                      <dt className="text-muted-foreground">Rating</dt>
                      <dd>
                        <Rating average={v.ratingAverage} count={v.ratingCount} />
                      </dd>
                    </>
                  )}
                </dl>
                {view === "suspended" && <OpenOrders items={openItems.filter((o) => o.vendor === v._id.toString())} />}
                <div className="mt-auto pt-4">
                  <VendorStatusButtons vendorId={v._id.toString()} status={v.status} />
                </div>
              </article>
            )
          })}
        </div>
      )}
    </>
  )
}

type OpenItem = {
  key: string
  vendor: string
  reference: string
  href: string
  status: string
  detail: string
  actions: ActionButton[]
  run: (to: string, note?: string) => Promise<ActionState>
  /** Shown when support has no action, e.g. a gift already out for delivery. */
  idle: string
}

function OpenOrders({ items }: { items: OpenItem[] }) {
  if (items.length === 0) return <p className="mt-4 text-sm text-muted-foreground">No open orders.</p>
  return (
    <div className="mt-4 rounded-lg border">
      <p className="border-b px-4 py-2 text-xs font-medium text-muted-foreground">Open orders needing a decision</p>
      <ul className="divide-y">
        {items.map((o) => (
          <li key={o.key} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
            <div>
              <Link href={o.href} className="font-mono text-xs hover:underline">
                {o.reference}
              </Link>
              <p className="text-xs text-muted-foreground">{o.detail}</p>
            </div>
            <div className="flex items-center gap-2">
              <StatusBadge status={o.status} />
              {o.actions.length > 0 ? <TransitionButtons actions={o.actions} run={o.run} withNote /> : <span className="text-xs text-muted-foreground">{o.idle}</span>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
