import type { Metadata } from "next"
import Link from "next/link"
import { Gift } from "lucide-react"
import { QueueTabs } from "@/components/shared/filters"
import { EmptyState, GiftStatusBadges, PageHeader } from "@/components/shared/primitives"
import { clientIp } from "@/lib/auth/client-ip"
import { requireUser } from "@/lib/auth/session"
import { formatMoney } from "@/lib/money"
import { findGiftOrders, GIFT_ORDER_VIEWS, giftQueueCounts, type GiftOrderView } from "@/lib/services/admin-orders"
import { recordView } from "@/lib/services/audit"
import { formatDate, singleParam } from "@/lib/utils"
import { AttentionBadge, TurnDeadline, TurnOwner } from "./attention"

export const metadata: Metadata = { title: "Gift orders" }

const VIEW_LABELS: Record<GiftOrderView, string> = {
  attention: "Needs attention",
  unaccepted: "Not accepted",
  overdue: "Late",
  reported: "Problem reported",
  failed: "Stuck",
  mine: "Mine",
  open: "Open",
  all: "All",
}
const EMPTY: Record<GiftOrderView, string> = {
  attention: "No order is late, stuck or waiting for support.",
  unaccepted: "Every shop has answered its orders in time.",
  overdue: "Every accepted gift is on time.",
  reported: "No shop has reported a problem that's still open.",
  failed: "No order is stuck: none with a suspended shop, never sent to its shop, or waiting for a refund.",
  mine: "Take an order, or have one given to you, and it's listed here until it's finished.",
  open: "No gift is waiting to be accepted or delivered.",
  all: "No gift orders yet.",
}

export default async function AdminOrdersPage({ searchParams }: { searchParams: Promise<{ view?: string | string[]; q?: string | string[] }> }) {
  const admin = await requireUser("admin")
  const params = await searchParams
  const view: GiftOrderView = GIFT_ORDER_VIEWS.find((v) => v === params.view) ?? "attention"
  const q = singleParam(params.q)?.trim() || undefined
  const [{ orders, truncated }, counts] = await Promise.all([findGiftOrders({ view, q, viewerId: admin.id }), giftQueueCounts(admin.id)])
  await recordView({ actor: admin, action: "orders.list", target: { kind: "list", id: "orders" }, details: { view, shown: orders.length, ...(q && { searched: true }) }, ip: await clientIp() })
  const href = (v: GiftOrderView) => `/admin/orders?view=${v}${q ? `&q=${encodeURIComponent(q)}` : ""}`

  return (
    <>
      <PageHeader title="Gift orders" description="Find any order by reference or customer email, follow up on late ones, and cancel with a refund when a shop can't deliver." />
      <QueueTabs current={view} items={GIFT_ORDER_VIEWS.map((v) => ({ value: v, href: href(v), label: VIEW_LABELS[v], count: v === "open" || v === "all" ? undefined : counts[v] }))} />
      <form className="mb-4">
        <input type="hidden" name="view" value={view} />
        <input
          name="q"
          defaultValue={q}
          maxLength={80}
          placeholder="Reference (GF-…) or customer email"
          aria-label="Search gift orders"
          className="h-10 w-full max-w-sm rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </form>
      {orders.length === 0 ? (
        <EmptyState icon={Gift} title={q ? "No matching orders" : "Nothing here"} description={q ? `Nothing in “${VIEW_LABELS[view]}” matches “${q}”.` : EMPTY[view]} />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full min-w-[920px] text-sm">
            <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-5 py-3 font-medium">Order</th>
                <th className="px-5 py-3 font-medium">Status</th>
                <th className="px-5 py-3 font-medium">Waiting for</th>
                <th className="px-5 py-3 font-medium">Customer → recipient</th>
                <th className="px-5 py-3 font-medium">Shop</th>
                <th className="px-5 py-3 font-medium">Deliver on</th>
                <th className="px-5 py-3 text-right font-medium">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {orders.map((o) => (
                <tr key={o.id} className="hover:bg-muted/30">
                  <td className="px-5 py-3">
                    <Link href={`/admin/orders/${o.id}`} className="whitespace-nowrap font-mono text-xs font-medium hover:underline">
                      {o.reference}
                    </Link>
                  </td>
                  <td className="px-5 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <GiftStatusBadges order={o} />
                      {o.attention && <AttentionBadge reason={o.attention} />}
                    </div>
                  </td>
                  <td className="px-5 py-3">
                    {o.turn && (
                      <>
                        <p>
                          <TurnOwner turn={o.turn} owner={o.owner} me={admin.id} />
                        </p>
                        <p className="text-xs text-muted-foreground">
                          <TurnDeadline turn={o.turn} />
                        </p>
                      </>
                    )}
                  </td>
                  <td className="px-5 py-3">
                    <p>{o.customerName}</p>
                    <p className="text-xs text-muted-foreground">{o.recipient}</p>
                  </td>
                  <td className="px-5 py-3">{o.vendorName}</td>
                  <td className="whitespace-nowrap px-5 py-3">{formatDate(o.deliveryDate)}</td>
                  <td className="tabular px-5 py-3 text-right">{formatMoney(o.totalCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {truncated && <p className="border-t px-5 py-3 text-xs text-muted-foreground">Showing the first 100. Search by reference or email to narrow it down.</p>}
        </div>
      )}
    </>
  )
}
