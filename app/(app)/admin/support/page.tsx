import type { Metadata } from "next"
import { Inbox } from "lucide-react"
import { EmptyState, PageHeader } from "@/components/shared/primitives"
import { clientIp } from "@/lib/auth/client-ip"
import { requireUser } from "@/lib/auth/session"
import { SUPPORT_TOPIC_LABELS, type SupportTopic } from "@/lib/domain/support"
import { openSupportMessages } from "@/lib/services/support"
import { formatDateTime } from "@/lib/utils"
import { DoneButton } from "./done-button"

export const metadata: Metadata = { title: "Support messages" }

/** Messages sent from the help page, oldest first. Reply by email, then mark them done. */
export default async function AdminSupportPage() {
  const admin = await requireUser("admin")
  const messages = await openSupportMessages(admin, await clientIp())

  return (
    <>
      <PageHeader title="Support messages" description="Sent from the help page, oldest first. Reply by email, then mark each one done. Done messages are deleted after a year." />
      {messages.length === 0 ? (
        <EmptyState icon={Inbox} title="No messages waiting" description="Every message has been answered." />
      ) : (
        <div className="space-y-3">
          {messages.map((m) => {
            const subject = `Re: your message to DiasporaConnect${m.reference ? ` (${m.reference})` : ""}`
            return (
              <article key={m._id.toString()} className="space-y-3 rounded-xl border bg-card p-5 text-sm">
                <div className="flex flex-wrap items-start justify-between gap-3">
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
                  <div className="flex gap-2">
                    <a href={`mailto:${encodeURIComponent(m.email)}?subject=${encodeURIComponent(subject)}`} className="inline-flex h-8 items-center rounded-md px-3 font-medium text-primary hover:underline">
                      Reply by email
                    </a>
                    <DoneButton messageId={m._id.toString()} />
                  </div>
                </div>
                <p className="whitespace-pre-wrap break-words">{m.message}</p>
              </article>
            )
          })}
        </div>
      )}
    </>
  )
}
