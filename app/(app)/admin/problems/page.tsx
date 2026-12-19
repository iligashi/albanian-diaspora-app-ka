import type { Metadata } from "next"
import Link from "next/link"
import { CheckCircle2 } from "lucide-react"
import { EmptyState, PageHeader } from "@/components/shared/primitives"
import { requireUser } from "@/lib/auth/session"
import { handledProblems, openProblems, PROBLEM_CATEGORY_LABELS } from "@/lib/services/problems"
import { cn, formatDateTime } from "@/lib/utils"
import { ProblemActions } from "./problem-actions"

export const metadata: Metadata = { title: "Problems" }
export const dynamic = "force-dynamic"

/**
 * Everything about money or an order that needs a person (roadmap DC-01): orders that
 * disagree with the payment ledger, payments with no answer, provider notices to check
 * and background tasks that kept failing. Each says what to do, links to the order where
 * there is one, and can be marked handled with a note. Refunds have their own page.
 */
export default async function AdminProblemsPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  await requireUser("admin")
  const handledView = (await searchParams).view === "handled"

  return (
    <>
      <PageHeader title="Problems" description="Orders and payments that need a person. Fix the order or the money where it belongs, then mark the problem handled and say what you did." />
      <nav className="mb-5 flex gap-1 text-sm">
        {[
          { href: "/admin/problems", label: "Open", active: !handledView },
          { href: "/admin/problems?view=handled", label: "Handled", active: handledView },
        ].map((t) => (
          <Link key={t.href} href={t.href} className={cn("rounded-md px-3 py-1.5", t.active ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground")}>
            {t.label}
          </Link>
        ))}
      </nav>
      {handledView ? <Handled /> : <Open />}
    </>
  )
}

async function Open() {
  const { problems, refundsWaiting } = await openProblems()
  return (
    <>
      {refundsWaiting > 0 && (
        <p className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {refundsWaiting} {refundsWaiting === 1 ? "refund hasn't" : "refunds haven't"} gone through.{" "}
          <Link href="/admin/refunds" className="font-medium underline">
            Open Refunds
          </Link>
        </p>
      )}
      {problems.length === 0 ? (
        <EmptyState icon={CheckCircle2} title="No open problems" description="Every recent order agrees with the payment ledger, and nothing is waiting for a person." />
      ) : (
        <div className="space-y-3">
          {problems.map((p) => (
            <article key={p.key} className="flex flex-col gap-4 rounded-xl border bg-card p-5 lg:flex-row lg:items-start">
              <div className="min-w-0 flex-1 space-y-1.5 text-sm">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{PROBLEM_CATEGORY_LABELS[p.category]}</p>
                <p className="font-semibold">
                  {p.title}
                  {p.reference && (
                    <>
                      {": "}
                      {p.href ? (
                        <Link href={p.href} className="font-mono text-primary hover:underline">
                          {p.reference}
                        </Link>
                      ) : (
                        <span className="font-mono">{p.reference}</span>
                      )}
                    </>
                  )}
                </p>
                <p className="text-muted-foreground">{p.action}</p>
                <p className="break-all font-mono text-xs text-muted-foreground">
                  {[...p.details, formatDateTime(p.at)].join(" · ")}
                </p>
              </div>
              <ProblemActions problemKey={p.key} sendToShop={p.repair?.orderId} />
            </article>
          ))}
        </div>
      )}
    </>
  )
}

async function Handled() {
  const resolutions = await handledProblems()
  if (resolutions.length === 0) return <EmptyState icon={CheckCircle2} title="Nothing handled yet" description="Problems you mark handled are listed here, with what was done." />
  return (
    <ul className="divide-y rounded-xl border bg-card text-sm">
      {resolutions.map((r) => (
        <li key={r._id.toString()} className="space-y-1 px-5 py-3">
          <p className="font-medium">
            {r.title ?? r.key}
            {r.reference && <span className="font-mono">: {r.reference}</span>}
          </p>
          <p>{r.note}</p>
          <p className="text-xs text-muted-foreground">
            {r.byName ?? "An admin"} · {formatDateTime(r.createdAt)}
          </p>
        </li>
      ))}
    </ul>
  )
}
