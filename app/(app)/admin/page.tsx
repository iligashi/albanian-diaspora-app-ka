import type { Metadata } from "next"
import Link from "next/link"
import { startOfMonth } from "date-fns"
import { CalendarDays, Gift, Receipt, Store, TriangleAlert, Users, Wallet } from "lucide-react"
import { RunPlansButton } from "./run-plans-button"
import { PageHeader, Section, StatCard } from "@/components/shared/primitives"
import { requireUser } from "@/lib/auth/session"
import { PAYMENT_CAPABILITY_LABELS, paymentCapabilities, type PaymentCapability } from "@/lib/domain/card-payments"
import type { JobState } from "@/lib/domain/job-health"
import { env } from "@/lib/env"
import { isEnabled } from "@/lib/features"
import { formatMoney } from "@/lib/money"
import { cardPayments } from "@/lib/payments"
import { Bill, Booking, GiftOrder, Transaction, User, Vendor } from "@/lib/models"
import { OPEN_BOOKING, OPEN_GIFT } from "@/lib/queries"
import { giftQueueCounts } from "@/lib/services/admin-orders"
import { jobHealth } from "@/lib/services/job-runs"
import { openProblems } from "@/lib/services/problems"
import { formatDateTime } from "@/lib/utils"

export const metadata: Metadata = { title: "Operations" }

const CAPABILITY_STYLE: Record<PaymentCapability, string> = {
  live: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  manual: "bg-sky-50 text-sky-800 ring-sky-200",
  simulated: "bg-amber-50 text-amber-900 ring-amber-200",
  unavailable: "bg-red-50 text-red-800 ring-red-200",
}

const JOB_STATE_TEXT: Record<JobState, string> = {
  ok: "Running on schedule",
  late: "Late: no recent run. Check the scheduler (docs/operations/incident-response.md)",
  failing: "Last run had failures",
  never: "Never run here: no scheduler calls it yet",
}

export default async function AdminHome() {
  const admin = await requireUser("admin")
  const monthStart = startOfMonth(new Date())
  const [problems, billsToSettle, pendingVendors, customers, openGifts, openBookings, volume, fees, signups, jobs, giftQueues] = await Promise.all([
    openProblems().then((p) => p.problems.length),
    Bill.countDocuments({ status: "paid" }),
    Vendor.countDocuments({ status: "pending" }),
    User.countDocuments({ role: "customer" }),
    GiftOrder.countDocuments(OPEN_GIFT),
    Booking.countDocuments({ status: { $in: OPEN_BOOKING } }),
    Transaction.aggregate<{ _id: string; total: number }>([
      { $match: { status: "succeeded", createdAt: { $gte: monthStart } } },
      { $group: { _id: "$type", total: { $sum: "$amountCents" } } },
    ]),
    // Platform revenue = service fees on orders that weren't refunded.
    Promise.all([
      Bill.aggregate([{ $match: { status: { $in: ["paid", "settled"] }, createdAt: { $gte: monthStart } } }, { $group: { _id: null, t: { $sum: "$feeCents" } } }]),
      GiftOrder.aggregate([
        { $match: { paymentStatus: "paid", createdAt: { $gte: monthStart } } },
        { $group: { _id: null, t: { $sum: "$feeCents" } } },
      ]),
      Booking.aggregate([
        { $match: { status: { $in: ["requested", "confirmed", "in_progress", "completed"] }, createdAt: { $gte: monthStart } } },
        { $group: { _id: null, t: { $sum: "$feeCents" } } },
      ]),
    ]).then((parts) => parts.reduce((sum, p) => sum + (p[0]?.t ?? 0), 0)),
    User.countDocuments({ role: "customer", createdAt: { $gte: monthStart } }),
    jobHealth("daily", env().CRON_INTERVAL_MINUTES),
    giftQueueCounts(admin.id),
  ])
  const cardMode = cardPayments()
  const payments = paymentCapabilities(cardMode, { wallets: isEnabled("wallets"), bills: isEnabled("bills") })
  const charged = volume.find((v) => v._id === "charge")?.total ?? 0
  const refunded = volume.find((v) => v._id === "refund")?.total ?? 0

  return (
    <>
      <PageHeader
        title="Operations"
        description="Everything that needs a person, plus how the month is going."
        actions={<RunPlansButton />}
      />

      <div className="grid gap-4 md:grid-cols-2">
        <Link href="/admin/orders" className={`flex items-center justify-between rounded-xl border bg-card p-5 hover:border-primary/40 ${giftQueues.attention > 0 ? "border-amber-300" : ""}`}>
          <div>
            <p className="text-sm text-muted-foreground">Gift orders that need support</p>
            <p className="tabular mt-1 text-3xl font-semibold">{giftQueues.attention}</p>
          </div>
          <Gift className={`size-8 ${giftQueues.attention > 0 ? "text-amber-600" : "text-primary"}`} />
        </Link>
        <Link href="/admin/problems" className={`flex items-center justify-between rounded-xl border bg-card p-5 hover:border-primary/40 ${problems > 0 ? "border-amber-300" : ""}`}>
          <div>
            <p className="text-sm text-muted-foreground">Problems to check</p>
            <p className="tabular mt-1 text-3xl font-semibold">{problems}</p>
          </div>
          <TriangleAlert className={`size-8 ${problems > 0 ? "text-amber-600" : "text-primary"}`} />
        </Link>
        {isEnabled("bills") && (
          <Link href="/admin/bills" className="flex items-center justify-between rounded-xl border bg-card p-5 hover:border-primary/40">
            <div>
              <p className="text-sm text-muted-foreground">Bills waiting to be paid to providers</p>
              <p className="tabular mt-1 text-3xl font-semibold">{billsToSettle}</p>
            </div>
            <Receipt className="size-8 text-primary" />
          </Link>
        )}
        <Link href="/admin/vendors" className="flex items-center justify-between rounded-xl border bg-card p-5 hover:border-primary/40">
          <div>
            <p className="text-sm text-muted-foreground">Vendor applications to review</p>
            <p className="tabular mt-1 text-3xl font-semibold">{pendingVendors}</p>
          </div>
          <Store className="size-8 text-primary" />
        </Link>
      </div>

      <Section title="Payments on this deployment" className="mt-6">
        <ul className="divide-y text-sm">
          {payments.map((p) => (
            <li key={p.what} className="flex flex-col gap-1 px-5 py-3 sm:flex-row sm:items-baseline sm:gap-4">
              <span className="font-medium sm:w-56 sm:shrink-0">{p.what}</span>
              <span className={`w-fit shrink-0 rounded px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${CAPABILITY_STYLE[p.capability]}`}>{PAYMENT_CAPABILITY_LABELS[p.capability]}</span>
              <span className="text-muted-foreground">{p.detail}</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Scheduled jobs" className="mt-6">
        <div className="space-y-2 p-5 text-sm">
          <p>
            <span className="font-medium">{JOB_STATE_TEXT[jobs.state]}</span>
            {jobs.lastStartedAt && <span className="text-muted-foreground"> · last run started {formatDateTime(jobs.lastStartedAt)}</span>}
          </p>
          {jobs.problems.length > 0 && (
            <ul className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-900">
              {jobs.problems.map((p) => (
                <li key={p.name}>
                  <span className="font-medium">{p.name}</span> {p.outcome}
                  {p.error && <span>: {p.error}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Section>

      <Section title="This month" className="mt-6">
        <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
          <StatCard label="Payment volume" value={formatMoney(charged - refunded)} hint={`${formatMoney(refunded)} refunded${cardMode === "live" ? "" : " · simulated, no money moved"}`} icon={Wallet} />
          <StatCard label="Service fee revenue" value={formatMoney(fees)} hint="Excludes refunded orders" icon={Wallet} />
          <StatCard label="Customers" value={customers} hint={`${signups} new this month`} icon={Users} href="/admin/users" />
          <StatCard label="Gift orders open" value={openGifts} icon={Gift} href="/admin/orders?view=open" />
          <StatCard label="Bookings open" value={openBookings} icon={CalendarDays} />
        </div>
      </Section>
    </>
  )
}
