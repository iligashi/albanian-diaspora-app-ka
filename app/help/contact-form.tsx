"use client"

import { useActionState } from "react"
import { CheckCircle2 } from "lucide-react"
import { Field, FormError, SubmitButton, selectClass } from "@/components/shared/form"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { SUPPORT_TOPIC_LABELS, SUPPORT_TOPICS, type SupportTopic } from "@/lib/domain/support"
import { sendSupportMessageAction } from "./actions"

/** The help page's contact form. Signed in, we already know who's writing; signed out, we ask. */
export function ContactForm({ signedInAs, reference, topic }: { signedInAs: string | null; reference?: string; topic?: SupportTopic }) {
  const [state, action] = useActionState(sendSupportMessageAction, {})
  const e = state.fieldErrors ?? {}
  const v = state.values ?? {}

  if (state.ok)
    return (
      <div role="status" className="flex gap-3 rounded-xl border bg-card p-5 text-sm">
        <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-600" />
        <p>{state.message}</p>
      </div>
    )

  return (
    <form action={action} className="space-y-4 rounded-xl border bg-card p-5" noValidate>
      <FormError state={state} />
      {signedInAs ? (
        <p className="text-sm text-muted-foreground">
          Sending as <span className="font-medium text-foreground">{signedInAs}</span>. We&apos;ll reply to your account&apos;s email.
        </p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Your name" name="name" error={e.name}>
            <Input id="name" name="name" autoComplete="name" maxLength={120} defaultValue={v.name} />
          </Field>
          <Field label="Email to reply to" name="email" error={e.email}>
            <Input id="email" name="email" type="email" autoComplete="email" maxLength={200} defaultValue={v.email} />
          </Field>
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="What's it about?" name="topic" error={e.topic}>
          <select id="topic" name="topic" defaultValue={v.topic ?? topic ?? ""} className={selectClass}>
            <option value="" disabled>
              Choose one
            </option>
            {SUPPORT_TOPICS.map((t) => (
              <option key={t} value={t}>
                {SUPPORT_TOPIC_LABELS[t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Order or error reference" name="reference" error={e.reference} hint="Optional, e.g. GF-1A2B3C">
          <Input id="reference" name="reference" maxLength={64} defaultValue={v.reference ?? reference} />
        </Field>
      </div>
      <Field label="Message" name="message" error={e.message}>
        <Textarea id="message" name="message" rows={5} maxLength={2000} defaultValue={v.message} />
      </Field>
      {/* Hidden from people (and screen readers); bots that fill every field give themselves away. */}
      <div aria-hidden className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
        <label htmlFor="website">Website</label>
        <input id="website" name="website" tabIndex={-1} autoComplete="off" />
      </div>
      <SubmitButton pendingText="Sending…">Send message</SubmitButton>
    </form>
  )
}
