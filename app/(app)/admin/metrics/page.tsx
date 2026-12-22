import type { Metadata } from "next"
import Link from "next/link"
import { AlertTriangle, CreditCard, Gift, Store, Timer } from "lucide-react"
import { PageHeader, Section, StatCard } from "@/components/shared/primitives"
import { requireUser } from "@/lib/auth/session"
import { KOSOVO_TIME_ZONE } from "@/lib/domain/deadlines"
import { METRIC_PERIODS, parsePeriod } from "@/lib/domain/metrics"
import type { Currency } from "@/lib/domain/money"
import { formatMoney } from "@/lib/money"
import { businessMetrics, type BusinessMetrics } from "@/lib/services/metrics"
import { cn, singleParam } from "@/lib/utils"

export const metadata: Metadata = { title: "Metrics" }

const percent = (value: number | null) => (value === null ? "–" : `${Math.round(value * 100)}%`)
const hours = (value: number | null) => (value === null ? "–" : value < 48 ? `${Math.round(value)} h` : `${(value / 24).toFixed(1)} days`)

/** "+25% on the previous 30 days", or nothing to compare with. */
function versus(value: number | null, days: number) {
  if (value === null) return `nothing in the ${days} days before`
  const sign = value > 0 ? "+" : value < 0 ? "−" : "±"
  return `${sign}${Math.abs(Math.round(value * 100))}% on the ${days} days before`
}

function amounts(byCurrency: Record<string, number>) {
  const entries = Object.entries(byCurrency)
  return entries.length ? entries.map(([cur, cents]) => formatMoney(cents, cur as Currency)).join(" · ") : formatMoney(0)
}

function DailyChart({ daily }: { daily: BusinessMetrics["gifts"]["daily"] }) {
  const peak = Math.max(1, ...daily.map((d) => d.values.placed))
  const label = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })
  return (
    <figure className="rounded-xl border bg-card p-5">
      <figcaption className="mb-4 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
        <span>Gift orders per day (Kosovo time)</span>
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-primary/25" aria-hidden /> placed
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-primary" aria-hidden /> paid
        </span>
      </figcaption>
      <ol className="flex h-40 items-end gap-px" aria-label="Gift orders per day">
        {daily.map(({ day, values }) => (
          <li key={day} className="relative flex h-full flex-1 items-end" title={`${label(day)}: ${values.placed} placed, ${values.paid} paid`}>
            <span className="sr-only">{`${label(day)}: ${values.placed} placed, ${values.paid} paid`}</span>
            <span className="absolute inset-x-0 bottom-0 rounded-t-sm bg-primary/25" style={{ height: `${(values.placed / peak) * 100}%` }} aria-hidden />
            <span className="absolute inset-x-0 bottom-0 rounded-t-sm bg-primary" style={{ height: `${(values.paid / peak) * 100}%` }} aria-hidden />
          </li>
        ))}
      </ol>
      <div className="mt-2 flex justify-between text-xs text-muted-foreground tabular" aria-hidden>
        <span>{label(daily[0].day)}</span>
        <span>{label(daily[daily.length - 1].day)}</span>
      </div>
    </figure>
  )
}

export default async function MetricsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireUser("admin")
  const days = parsePeriod(singleParam((await searchParams).days))
  const m = await businessMetrics(days)
  const g = m.gifts
  const backlog = [
    { label: "Support messages without a reply", n: m.backlog.unansweredMessages, href: "/admin/support" },
    { label: "Open refunds", n: m.backlog.openRefunds, href: "/admin/refunds" },
    { label: "Payments with an unknown result", n: m.backlog.unknownPayments, href: "/admin" },
    { label: "Failed outbox events", n: m.backlog.failedOutbox, href: "/admin" },
    { label: "Provider events to review", n: m.backlog.providerEvents, href: "/admin" },
    { label: "Shops awaiting approval", n: m.backlog.pendingVendors, href: "/admin/vendors" },
  ]

  return (
    <>
      <PageHeader
        title="Metrics"
        description={`How the gift pilot is doing over the last ${days} days, compared with the ${days} days before. Days are in Kosovo time (${KOSOVO_TIME_ZONE}).`}
        actions={
          <nav className="flex rounded-lg border p-0.5 text-sm" aria-label="Period">
            {METRIC_PERIODS.map((p) => (
              <Link key={p} href={`/admin/metrics?days=${p}`} aria-current={p === days ? "page" : undefined} className={cn("rounded-md px-3 py-1", p === days ? "bg-secondary font-medium" : "text-muted-foreground hover:text-foreground")}>
                {p} days
              </Link>
            ))}
          </nav>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Gift orders placed" value={g.placed} hint={versus(g.change.placed, days)} icon={Gift} href="/admin/orders" />
        <StatCard label="Paid" value={`${g.paid} · ${percent(g.paymentConversion)}`} hint={`of orders placed · ${versus(g.change.paid, days)}`} icon={CreditCard} />
        <StatCard label="Delivered on time" value={percent(g.onTime)} hint={`${g.deliveredOnTime} of ${g.deliveredTimed} delivered by 20:00 on the delivery day`} icon={Timer} />
        <StatCard label="Gift sales" value={amounts(m.money.gmv)} hint={`paid orders · fees kept ${amounts(m.money.fees)}`} icon={Store} />
      </div>

      <div className="mt-6">
        <DailyChart daily={g.daily} />
      </div>

      <div className="mt-8 grid gap-8 lg:grid-cols-2">
        <Section title="Fulfilment">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border bg-card p-5 text-sm">
            <dt className="text-muted-foreground">Payment to accepted (median)</dt>
            <dd className="tabular text-right font-medium">{hours(g.hoursToAccept)}</dd>
            <dt className="text-muted-foreground">Payment to delivered (median)</dt>
            <dd className="tabular text-right font-medium">{hours(g.hoursToDeliver)}</dd>
            <dt className="text-muted-foreground">Support alerted about a missed deadline</dt>
            <dd className="tabular text-right font-medium">{g.alerted}</dd>
            <dt className="text-muted-foreground">Rejected by the shop</dt>
            <dd className="tabular text-right font-medium">{g.rejected}</dd>
            <dt className="text-muted-foreground">Cancelled</dt>
            <dd className="tabular text-right font-medium">{g.cancelled}</dd>
            <dt className="text-muted-foreground">Refunded</dt>
            <dd className="tabular text-right font-medium">
              {g.refunded} · {amounts(m.money.refunded)}
            </dd>
          </dl>
        </Section>

        <Section title="Payments and customers">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border bg-card p-5 text-sm">
            <dt className="text-muted-foreground">Gift charges that went through</dt>
            <dd className="tabular text-right font-medium">{m.payments.succeeded}</dd>
            <dt className="text-muted-foreground">Charges declined or failed</dt>
            <dd className="tabular text-right font-medium">
              {m.payments.failed} · {percent(m.payments.failureRate)}
            </dd>
            <dt className="text-muted-foreground">Charges with an unknown result</dt>
            <dd className="tabular text-right font-medium">{m.payments.unknown}</dd>
            <dt className="text-muted-foreground">New customer accounts</dt>
            <dd className="tabular text-right font-medium">
              {m.customers.signups} <span className="font-normal text-muted-foreground">({versus(m.customers.signupsChange, days)})</span>
            </dd>
            <dt className="text-muted-foreground">Customers who paid for a gift</dt>
            <dd className="tabular text-right font-medium">{m.customers.active}</dd>
            <dt className="text-muted-foreground">…of them more than once</dt>
            <dd className="tabular text-right font-medium">{m.customers.repeat}</dd>
          </dl>
        </Section>

        <Section title="Busiest shops">
          {g.topVendors.length === 0 ? (
            <p className="rounded-xl border bg-card p-5 text-sm text-muted-foreground">No paid gift orders in this period.</p>
          ) : (
            <table className="w-full overflow-hidden rounded-xl border bg-card text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr className="border-b">
                  <th className="p-3 font-normal">Shop</th>
                  <th className="p-3 text-right font-normal">Paid orders</th>
                  <th className="p-3 text-right font-normal">Delivered</th>
                  <th className="p-3 text-right font-normal">Delivered on time</th>
                </tr>
              </thead>
              <tbody>
                {g.topVendors.map((v) => (
                  <tr key={v.id} className="border-b last:border-0">
                    <td className="p-3">{v.name}</td>
                    <td className="tabular p-3 text-right">{v.orders}</td>
                    <td className="tabular p-3 text-right">{v.delivered}</td>
                    <td className="tabular p-3 text-right">{percent(v.onTime)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            Shops: {m.vendors.approved} approved, {m.vendors.pending} awaiting approval, {m.vendors.suspended} suspended.
          </p>
        </Section>

        <Section title="Waiting on support (now)">
          <ul className="divide-y rounded-xl border bg-card text-sm">
            {backlog.map((b) => (
              <li key={b.label}>
                <Link href={b.href} className="flex items-center justify-between gap-3 p-3 hover:bg-secondary/50">
                  <span className="flex items-center gap-2">
                    {b.n > 0 && <AlertTriangle className="size-4 text-amber-600" aria-hidden />}
                    {b.label}
                  </span>
                  <span className={cn("tabular font-medium", b.n === 0 && "text-muted-foreground")}>{b.n}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      </div>

      <p className="mt-8 text-xs text-muted-foreground">
        Orders count in the period they were placed in. Sales are what customers paid for gift orders, fees included; refunded orders count in sales but not in fees kept. Money refunded is what was refunded during the period. Charge attempts count each try, so one order paid on the second try has one failure. Bills and bookings aren&apos;t counted here yet.
      </p>
    </>
  )
}
