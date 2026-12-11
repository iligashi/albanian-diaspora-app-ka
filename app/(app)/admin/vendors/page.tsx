import type { Metadata } from "next"
import { Store } from "lucide-react"
import { SubNav } from "@/components/shared/filters"
import { EmptyState, PageHeader, StatusBadge } from "@/components/shared/primitives"
import { Rating } from "@/components/shared/rating"
import { TransitionButtons } from "@/components/shared/transition-buttons"
import { requireUser } from "@/lib/auth/session"
import { availableActions, giftMachine, type GiftStatus } from "@/lib/domain/workflow"
import { GiftOrder, User, Vendor } from "@/lib/models"
import { OPEN_GIFT } from "@/lib/queries"
import { adminGiftAction } from "../actions"
import { formatDate, humanize } from "@/lib/utils"
import { VendorStatusButtons } from "./vendor-status-buttons"

export const metadata: Metadata = { title: "Vendors" }

const VIEWS = ["pending", "approved", "suspended"] as const

export default async function AdminVendorsPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  await requireUser("admin")
  const { view: raw } = await searchParams
  const view = VIEWS.includes(raw as (typeof VIEWS)[number]) ? (raw as (typeof VIEWS)[number]) : "pending"
  const vendors = await Vendor.find({ status: view }).sort({ createdAt: view === "pending" ? 1 : -1 }).lean()
  const owners = new Map((await User.find({ _id: { $in: vendors.map((v) => v.user) } }).select("firstName lastName email").lean()).map((u) => [u._id.toString(), u]))
  // Suspended shops can't act on their open orders, so support decides on each one here.
  const openOrders =
    view === "suspended"
      ? await GiftOrder.find({ vendor: { $in: vendors.map((v) => v._id) }, status: { $in: OPEN_GIFT } })
          .sort({ deliveryDate: 1 })
          .select("vendor reference status deliveryDate recipient.fullName recipient.city")
          .lean()
      : []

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
                {view === "suspended" && <OpenOrders orders={openOrders.filter((o) => o.vendor.equals(v._id))} />}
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

type OpenOrder = { _id: { toString(): string }; reference: string; status: GiftStatus; deliveryDate: Date; recipient: { fullName: string; city: string } }

function OpenOrders({ orders }: { orders: OpenOrder[] }) {
  if (orders.length === 0) return <p className="mt-4 text-sm text-muted-foreground">No open orders.</p>
  return (
    <div className="mt-4 rounded-lg border">
      <p className="border-b px-4 py-2 text-xs font-medium text-muted-foreground">Open orders needing a decision</p>
      <ul className="divide-y">
        {orders.map((o) => {
          const actions = availableActions(giftMachine, o.status, "admin")
          return (
            <li key={o._id.toString()} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
              <div>
                <p className="font-mono text-xs">{o.reference}</p>
                <p className="text-xs text-muted-foreground">
                  {o.recipient.fullName} · {o.recipient.city} · {formatDate(o.deliveryDate)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge status={o.status} />
                {actions.length > 0 ? (
                  <TransitionButtons actions={actions} run={adminGiftAction.bind(null, o._id.toString())} withNote />
                ) : (
                  <span className="text-xs text-muted-foreground">On its way: confirm delivery with the shop</span>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
