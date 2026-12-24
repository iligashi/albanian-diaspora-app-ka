import type { Metadata } from "next"
import Link from "next/link"
import { History } from "lucide-react"
import { EmptyState, PageHeader, StatusBadge } from "@/components/shared/primitives"
import { adminOrderHref } from "@/lib/admin-links"
import { requireUser } from "@/lib/auth/session"
import { isValidObjectId } from "mongoose"
import { Bill, Booking, GiftOrder, JobRun, User, Vendor, type AuditAction } from "@/lib/models"
import { AUDIT_PAGE_SIZE, findAuditEvents } from "@/lib/services/audit"
import { formatDateTime, singleParam } from "@/lib/utils"

export const metadata: Metadata = { title: "Audit log" }

const ACTION_LABELS: Record<AuditAction, string> = {
  "bill.settle": "Settle bill",
  "bill.refund": "Refund bill",
  "vendor.set_status": "Change vendor status",
  "gift.update": "Change gift order",
  "booking.update": "Change booking",
  "refund.retry": "Retry refund",
  "user.set_status": "Change account status",
  "user.sign_out_everywhere": "Sign out everywhere",
  "user.reset_mfa": "Reset two-step sign-in",
  "jobs.run": "Run plans and reminders",
  "gift.view": "View gift order",
  "booking.view": "View booking",
  "users.list": "View users",
  "orders.list": "View gift orders",
  "bills.list": "View bills",
  "refunds.list": "View refunds",
  "vendors.list": "View vendors",
  "support.list": "View support messages",
  "support.assign": "Assign support message",
  "gift.assign": "Assign gift order",
  "support.answer": "Mark support message answered",
  "support.done": "Mark support message done",
  "support.reopen": "Reopen support message",
  "problem.resolve": "Mark problem handled",
  "gift.send_to_shop": "Send gift order to the shop",
}

/** Small facts as "key: value", skipping anything that isn't a plain value. */
function describeDetails(details: unknown) {
  if (!details || typeof details !== "object") return null
  const parts = Object.entries(details as Record<string, unknown>)
    .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
    .map(([k, v]) => `${k}: ${String(v)}`)
  return parts.length ? parts.join(" · ") : null
}

/** The chain check from the latest daily job, so this page doesn't rescan the whole log. */
async function lastChainCheck() {
  const run = await JobRun.findOne({ job: "daily", "steps.name": "auditLog" }, { finishedAt: 1, startedAt: 1, steps: 1 }).sort({ startedAt: -1 }).lean()
  const step = run?.steps.find((s) => s.name === "auditLog")
  if (!run || !step) return null
  return { at: run.finishedAt ?? run.startedAt, ok: step.outcome === "ok", result: step.result as { entries?: number; head?: string } | undefined, error: step.error }
}

/**
 * Every admin change (asked for, then how it ended) and every look at customers' personal
 * data, newest first (DC-013). Entries can't be edited or removed, and the daily job checks
 * their hash chain.
 */
/**
 * What each entry was about, in words: a shop's name, a person's name, an order's
 * reference. One query per kind for the whole page, not one per row.
 */
async function targetNames(targets: Array<{ kind: string; id?: string | null }>) {
  const idsOf = (kind: string) => [...new Set(targets.filter((t) => t.kind === kind && t.id && isValidObjectId(t.id)).map((t) => t.id!))]
  const [vendors, users, gifts, bills, bookings] = await Promise.all([
    Vendor.find({ _id: { $in: idsOf("vendor") } }).select("businessName").lean(),
    User.find({ _id: { $in: idsOf("user") } }).select("firstName lastName").lean(),
    GiftOrder.find({ _id: { $in: idsOf("gift") } }).select("reference").lean(),
    Bill.find({ _id: { $in: idsOf("bill") } }).select("reference").lean(),
    Booking.find({ _id: { $in: idsOf("booking") } }).select("reference").lean(),
  ])
  return new Map<string | null | undefined, string>([
    ...vendors.map((v) => [v._id.toString(), v.businessName] as const),
    ...users.map((u) => [u._id.toString(), `${u.firstName} ${u.lastName}`] as const),
    ...[...gifts, ...bills, ...bookings].map((o) => [o._id.toString(), o.reference] as const),
  ])
}

export default async function AdminAuditPage({ searchParams }: { searchParams: Promise<{ actor?: string | string[]; target?: string | string[]; before?: string | string[] }> }) {
  await requireUser("admin")
  const params = await searchParams
  const actor = singleParam(params.actor)
  const target = singleParam(params.target)
  const before = Number(singleParam(params.before)) || undefined
  const [events, check] = await Promise.all([findAuditEvents({ actorId: actor, targetId: target, before }), lastChainCheck()])
  const filtered = Boolean(actor || target)
  const names = await targetNames(events.map((e) => e.target))
  const older = events.length === AUDIT_PAGE_SIZE ? events[events.length - 1].seq : null
  const keep = new URLSearchParams({ ...(actor ? { actor } : {}), ...(target ? { target } : {}) })

  return (
    <>
      <PageHeader
        title="Audit log"
        description="What admins changed and which customer records they opened. Entries can't be edited or removed; each is chained to the one before it, and the chain is checked every day."
      />
      <p className={`mb-4 rounded-lg border px-4 py-3 text-sm ${check && !check.ok ? "border-destructive/40 bg-destructive/5 text-destructive" : "bg-card"}`}>
        {!check
          ? "The chain hasn't been checked yet: the daily job checks it."
          : check.ok
            ? `Chain checked ${formatDateTime(check.at)}: ${check.result?.entries ?? 0} entries, all intact.`
            : `Chain check ${formatDateTime(check.at)} found a problem: ${check.error ?? "unknown"}. Follow the incident runbook.`}
      </p>
      {filtered && (
        <p className="mb-4 text-sm">
          Showing entries {actor ? "by one admin" : "about one record"}.{" "}
          <Link href="/admin/audit" className="font-medium text-primary hover:underline">
            Show all
          </Link>
        </p>
      )}
      {events.length === 0 ? (
        <EmptyState icon={History} title="Nothing recorded yet" description="Admin changes and views of customer records will appear here." />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full text-sm">
            <thead className="border-b text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">#</th>
                <th className="px-4 py-2 font-medium">When</th>
                <th className="px-4 py-2 font-medium">Admin</th>
                <th className="px-4 py-2 font-medium">What</th>
                <th className="px-4 py-2 font-medium">Record</th>
                <th className="px-4 py-2 font-medium">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => {
                const facts = describeDetails(e.details)
                return (
                  <tr key={e.seq} className="border-b align-top last:border-0">
                    <td className="tabular px-4 py-2 text-muted-foreground">{e.seq}</td>
                    <td className="whitespace-nowrap px-4 py-2">{formatDateTime(e.at)}</td>
                    <td className="px-4 py-2">
                      <Link href={`/admin/audit?actor=${e.actor.id.toString()}`} className="hover:underline">
                        {e.actor.name || e.actor.email || e.actor.id.toString()}
                      </Link>
                      {e.actor.ip && <p className="text-xs text-muted-foreground">{e.actor.ip}</p>}
                    </td>
                    <td className="px-4 py-2">
                      {ACTION_LABELS[e.action as AuditAction] ?? e.action}
                      {e.reason && <p className="text-xs text-muted-foreground">“{e.reason}”</p>}
                      {facts && <p className="text-xs text-muted-foreground">{facts}</p>}
                    </td>
                    <td className="px-4 py-2">
                      {e.target.id ? (
                        <span className="flex flex-col">
                          {names.get(e.target.id) && <span className="text-sm">{names.get(e.target.id)}</span>}
                          {adminOrderHref(e.target.kind, e.target.id) ? (
                            <Link href={adminOrderHref(e.target.kind, e.target.id)!} className="font-mono text-xs hover:underline">
                              {e.target.id}
                            </Link>
                          ) : (
                            <span className="font-mono text-xs">{e.target.id}</span>
                          )}
                          <Link href={`/admin/audit?target=${encodeURIComponent(e.target.id)}`} className="text-xs text-muted-foreground hover:underline">
                            {e.target.kind} history
                          </Link>
                        </span>
                      ) : (
                        <span className="text-muted-foreground">{e.target.kind}</span>
                      )}
                    </td>
                    <td className="px-4 py-2">
                      <StatusBadge status={e.outcome} />
                      {e.of && <p className="text-xs text-muted-foreground">for #{e.of}</p>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {older && (
        <p className="mt-4 text-sm">
          <Link href={`/admin/audit?${new URLSearchParams({ ...Object.fromEntries(keep), before: String(older) })}`} className="font-medium text-primary hover:underline">
            Older entries
          </Link>
        </p>
      )}
    </>
  )
}
