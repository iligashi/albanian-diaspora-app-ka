"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import { Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { confirmIdentityAction } from "@/app/(app)/account-actions"
import { MfaCodeFields } from "./mfa-code-form"
import { FormError, type FormState } from "./form"

/**
 * Step-up in place (DC-013, roadmap DC-00). A sensitive action refused for want of a fresh
 * code opens a prompt for one right where the person is; once it's accepted, the same
 * action runs again with what they already entered (a reason, a receipt number). Closing
 * the prompt leaves the refusal as it was, with its "Enter a code" link to /confirm.
 */

type Refusable = { stepUp?: boolean }

let pending: ((confirmed: boolean) => void) | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => (listeners.add(listener), () => listeners.delete(listener))
const isAsking = () => pending !== null
const settle = (confirmed: boolean) => {
  const resolve = pending
  pending = null
  listeners.forEach((l) => l())
  resolve?.(confirmed)
}

/** Asks for a code. True once one was accepted; false if the prompt was closed, or there's none on this page. */
function askForCode(): Promise<boolean> {
  if (listeners.size === 0) return Promise.resolve(false)
  pending?.(false)
  return new Promise((resolve) => {
    pending = resolve
    listeners.forEach((l) => l())
  })
}

/** Runs an action; if it's refused for want of a fresh code, asks for one and runs it once more. */
export async function withStepUp<R extends Refusable>(run: () => Promise<R>): Promise<R> {
  const result = await run()
  if (!result.stepUp || !(await askForCode())) return result
  return run()
}

/** The same for a form action (`useActionState`); the retry sends the same form data. Make it once, outside the component. */
export function withStepUpForm<S extends Refusable>(action: (state: S, formData: FormData) => Promise<S>) {
  return (state: S, formData: FormData) => withStepUp(() => action(state, formData))
}

/** The prompt. Mounted once, by the app shell. */
export function StepUpHost() {
  const asking = useSyncExternalStore(subscribe, isAsking, () => false)
  // A new form each time, so a past attempt's error isn't shown again.
  const [round, setRound] = useState(0)
  useEffect(() => {
    if (asking) setRound((r) => r + 1)
  }, [asking])
  // Answered if the page goes away while asking (the action's caller is gone too).
  useEffect(() => () => settle(false), [])
  return (
    <Dialog open={asking} onOpenChange={(open) => !open && settle(false)}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Confirm it&apos;s you</DialogTitle>
          <DialogDescription>Enter a code from your authenticator app to carry on. You won&apos;t be asked again for 15 minutes.</DialogDescription>
        </DialogHeader>
        {asking && <StepUpForm key={round} onConfirmed={() => settle(true)} />}
      </DialogContent>
    </Dialog>
  )
}

/**
 * Sent outside a transition on purpose: the action that asked is still waiting in its own
 * transition, and React holds back every transition's updates until that one ends, so a
 * form action here would never show its answer.
 */
function StepUpForm({ onConfirmed }: { onConfirmed: () => void }) {
  const [state, setState] = useState<FormState>({})
  const [checking, setChecking] = useState(false)
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (checking) return
    setChecking(true)
    const result = await confirmIdentityAction({}, new FormData(event.currentTarget)).catch(() => ({ error: "Couldn't check the code. Try again." }) as FormState)
    setChecking(false)
    setState(result)
    if (result.ok) onConfirmed()
  }
  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <input type="hidden" name="stay" value="1" />
      <FormError state={state} />
      <MfaCodeFields error={state.fieldErrors?.code} />
      <Button type="submit" className="w-full" disabled={checking}>
        {checking && <Loader2 className="animate-spin" />}
        {checking ? "Checking…" : "Confirm and continue"}
      </Button>
    </form>
  )
}
