import type { Metadata } from "next"
import Link from "next/link"
import { Inbox } from "lucide-react"
import { EmptyState, PageHeader } from "@/components/shared/primitives"
import { clientIp } from "@/lib/auth/client-ip"
import { requireUser } from "@/lib/auth/session"
import { describeWait, isReplyOverdue, SUPPORT_REPLY_TARGET_HOURS, SUPPORT_TOPIC_LABELS, SUPPORT_VIEWS, type SupportTopic, type SupportView } from "@/lib/domain/support"
import { listSupportMessages, supportCounts, supportOwners } from "@/lib/services/support"
import { cn, formatDateTime, singleParam } from "@/lib/utils"
import { OpenMessageActions, ReopenButton } from "./message-actions"

export const metadata: Metadata = { title: "Support messages" }

const VIEW_TEXT: Record<SupportView, { label: string; emptyTitle: string; empty: string }> = {
  waiting: { label: "Needs a reply", emptyTitle: "No messages waiting", empty: "Every message has been answered." },
  answered: { label: "Answered", emptyTitle: "Nothing here", empty: "Messages you've replied to stay here until they're marked done." },
  mine: { label: "Mine", emptyTitle: "You have no messages", empty: "Take a message, or have one given to you, and it's listed here until it's done." },
  done: { label: "Done", emptyTitle: "Nothing done yet", empty: "Messages marked done are listed here for a year." },
}

type Message = Awaited<ReturnType<typeof listSupportMessages>>[number]

/** Messages sent from the help page: take one, reply by email, mark it answered, then done. */
export default async function AdminSupportPage({ searchParams }: { searchParams: Promise<{ view?: string | string[] }> }) {
  const admin = await requireUser("admin")
  const asked = singleParam((await searchParams).view)
  const view = SUPPORT_VIEWS.find((v) => v === asked) ?? "waiting"
  const [messages, counts, admins] = await Promise.all([listSupportMessages(admin, view, await clientIp()), supportCounts(admin.id), supportOwners()])
  const now = new Date()

  return (
    <>
      <PageHeader title="Support messages" description="Sent from the help page. Take a message, reply by email, mark it answered, then done once it's settled. Done messages are deleted after a year." />
      <nav className="mb-5 flex flex-wrap gap-1 text-sm">
        {SUPPORT_VIEWS.map((v) => (
          <Link
            key={v}
            href={v === "waiting" ? "/admin/support" : `/admin/support?view=${v}`}
            aria-current={v === view ? "page" : undefined}
            className={cn("rounded-md px-3 py-1.5", v === view ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground")}
          >
            {VIEW_TEXT[v].label}
            {v !== "done" && ` (${counts[v]})`}
          </Link>
        ))}
      </nav>
      {messages.length === 0 ? (
        <EmptyState icon={Inbox} title={VIEW_TEXT[view].emptyTitle} description={VIEW_TEXT[view].empty} />
      ) : (
        <div className="space-y-3">
          {messages.map((m) => {
            const id = m._id.toString()
            const subject = `Re: your message to DiasporaConnect${m.reference ? ` (${m.reference})` : ""}`
            return (
              <article key={id} className="space-y-3 rounded-xl border bg-card p-5 text-sm">
                <div>
                  <p className="font-semibold">
                    {m.name} <span className="font-normal text-muted-foreground">· {m.email}</span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {SUPPORT_TOPIC_LABELS[m.topic as SupportTopic] ?? m.topic}
                    {m.reference && (
                      <>
                        {" · "}
                        <span className="font-mono">{m.reference}</span>
                      </>
                    )}
                    {" · "}
                    {formatDateTime(m.createdAt)}
                    {m.user ? " · signed in" : " · not signed in, so check it's them before changing their account"}
                  </p>
                </div>
                <p className="whitespace-pre-wrap break-words">{m.message}</p>
                <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
                  <Progress message={m} me={admin.id} now={now} />
                  <div className="flex flex-wrap gap-2">
                    <a href={`mailto:${encodeURIComponent(m.email)}?subject=${encodeURIComponent(subject)}`} className="inline-flex h-8 items-center rounded-md px-3 font-medium text-primary hover:underline">
                      Reply by email
                    </a>
                    {m.status === "done" ? (
                      <ReopenButton messageId={id} />
                    ) : (
                      <OpenMessageActions messageId={id} ownerId={m.owner?.id ?? null} me={admin.id} admins={admins} answered={Boolean(m.respondedAt)} />
                    )}
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}
    </>
  )
}

/** Who has the message, and how long each step took. */
function Progress({ message: m, me, now }: { message: Message; me: string; now: Date }) {
  const by = (person: Message["owner"]) => (person ? ` by ${person.id === me ? "you" : person.name}` : "")
  const done = m.status === "done"
  const overdue = isReplyOverdue(m, now)
  return (
    <div className="space-y-0.5 text-xs text-muted-foreground">
      <p className={cn(!done && (!m.owner || !m.owner.active) && "font-medium text-amber-700")}>
        {!m.owner ? (done ? "Nobody had it" : "Nobody has this yet") : `Owner: ${m.owner.id === me ? "you" : m.owner.name}`}
        {!done && m.owner && !m.owner.active && " (can't sign in as an admin any more: give it to someone else)"}
      </p>
      {m.respondedAt ? (
        <p>
          Answered after {describeWait(m.createdAt, m.respondedAt)}
          {by(m.responder)}
        </p>
      ) : (
        <p className={cn(overdue && "font-medium text-destructive")}>
          {done ? "No reply recorded" : `Waiting ${describeWait(m.createdAt, now)}`}
          {overdue && `, past the ${SUPPORT_REPLY_TARGET_HOURS[m.topic as SupportTopic]}-hour reply target`}
        </p>
      )}
      {done && m.doneAt && (
        <p>
          Done after {describeWait(m.createdAt, m.doneAt)}
          {by(m.closer)}
        </p>
      )}
    </div>
  )
}
