import type { Metadata } from "next"
import { CalendarClock, Gift, Receipt, Repeat, Wrench } from "lucide-react"
import { EmptyState, PageHeader, StatusBadge } from "@/components/shared/primitives"
import { requireUser } from "@/lib/auth/session"
import { connectDB } from "@/lib/db"
import { format, money } from "@/lib/domain/money"
import { quoteBill, quoteBooking, quoteGift } from "@/lib/domain/pricing"
import { Offering, Product, Recipient, Wallet } from "@/lib/models"
import { currencyOf } from "@/lib/services/core"
import { plansFor } from "@/lib/services/plans"
import { formatDate } from "@/lib/utils"
import { PlanControls } from "./plan-controls"

export const metadata: Metadata = { title: "Recurring plans" }

const KIND_ICON = { bill: Receipt, gift: Gift, booking: Wrench } as const
const INTERVAL_LABEL = { weekly: "Every week", biweekly: "Every 2 weeks", monthly: "Every month", yearly: "Every year" } as const

export default async function PlansPage() {
  const user = await requireUser("customer")
  await connectDB()
  const plans = await plansFor(user.id)
  const walletIds = plans.map((p) => p.payWith).filter((p) => p !== "card")
  const [wallets, recipients, products, offerings] = await Promise.all([
    Wallet.find({ _id: { $in: walletIds } }).select("name").lean(),
    Recipient.find({ owner: user.id }).select("_id").lean(),
    Product.find({ _id: { $in: plans.flatMap((p) => p.gift?.productId ?? []) } }).select("name priceCents currency").lean(),
    Offering.find({ _id: { $in: plans.flatMap((p) => p.booking?.offeringId ?? []) } }).select("title priceCents currency").lean(),
  ])
  /** What one run costs at today's prices, fee included, as the checkout showed it. */
  const perRun = (p: (typeof plans)[number]) => {
    if (p.kind === "bill" && p.bill?.amountCents) return quoteBill(money(p.bill.amountCents, currencyOf(p))).total
    const product = p.gift && products.find((x) => x._id.equals(p.gift!.productId!))
    if (product) return quoteGift({ name: product.name, unitPrice: money(product.priceCents, currencyOf(product)) }, p.gift!.quantity ?? 1).total
    const offering = p.booking && offerings.find((x) => x._id.equals(p.booking!.offeringId!))
    if (offering) return quoteBooking({ title: offering.title, price: money(offering.priceCents, currencyOf(offering)) }).total
    return null
  }
  const walletName = (id: string) => (id === "card" ? "Card" : (wallets.find((w) => w._id.toString() === id)?.name ?? "Wallet"))

  return (
    <>
      <PageHeader
        title="Recurring plans"
        description="Set it once and we take care of it: monthly bills, regular cleaning, flowers on every birthday."
      />
      {plans.length === 0 ? (
        <EmptyState
          icon={Repeat}
          title="No recurring plans yet"
          description={
            recipients.length === 0
              ? "Add a family member, then choose “Repeat” when you pay a bill, send a gift or book a service."
              : "Choose “Repeat” when you pay a bill, send a gift or book a service, and it will happen automatically."
          }
        />
      ) : (
        <ul className="space-y-3">
          {plans.map((p) => {
            const Icon = KIND_ICON[p.kind]
            const cost = perRun(p)
            const amount = cost ? ` · ${format(cost)} each time, fee included` : ""
            return (
              <li key={p._id.toString()} className="rounded-xl border bg-card p-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="flex min-w-0 gap-3">
                    <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-accent text-accent-foreground">
                      <Icon className="size-5" />
                    </span>
                    <div className="min-w-0">
                      <p className="font-semibold">{p.title}</p>
                      <p className="text-sm text-muted-foreground">
                        {INTERVAL_LABEL[p.interval]}
                        {amount} · paid with {walletName(p.payWith)}
                      </p>
                      <p className="mt-2 flex items-center gap-1.5 text-sm">
                        <CalendarClock className="size-4 text-muted-foreground" />
                        {p.status === "active" ? <>Next: {formatDate(p.nextOccurrence)}</> : <span className="text-muted-foreground">Paused</span>}
                      </p>
                      {p.lastResult && (
                        <p className={`mt-1 text-xs ${p.consecutiveFailures > 0 ? "text-destructive" : "text-muted-foreground"}`}>
                          Last run: {p.lastResult}
                          {p.lastRunAt ? ` (${formatDate(p.lastRunAt)})` : ""}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-3">
                    <StatusBadge status={p.status === "active" ? "active" : "paused"} />
                    <PlanControls planId={p._id.toString()} status={p.status as "active" | "paused"} />
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      )}
      <p className="mt-6 text-xs text-muted-foreground">
        Orders are placed automatically ahead of time: bills on the day, gifts 3 days before delivery, services 4 days before the visit. A plan pauses itself after 3 failed attempts and we&apos;ll tell you why.
      </p>
    </>
  )
}
