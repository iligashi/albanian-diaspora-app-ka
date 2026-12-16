"use client"

import { useEffect, useRef, useState } from "react"
import { useFormStatus } from "react-dom"
import { AlertCircle, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { Button, type ButtonProps } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import { confirmHref } from "./action-result"

export type FormState = {
  ok?: boolean
  message?: string
  error?: string
  /** The action needs a fresh two-step code (DC-013). */
  stepUp?: boolean
  fieldErrors?: Record<string, string>
  values?: Record<string, string>
}

export function Field({
  label,
  name,
  error,
  hint,
  children,
  className,
}: {
  label: string
  name: string
  error?: string
  hint?: React.ReactNode
  children: React.ReactNode
  className?: string
}) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={name}>{label}</Label>
      {children}
      {error ? (
        <p id={`${name}-error`} className="text-xs font-medium text-destructive">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  )
}

/**
 * The checkout's idempotency key (task 21). Each time a checkout form is shown it gets
 * a fresh key, and every submission of that form sends it, so a double submit or a
 * retry after an error places one order. Reloading or opening the checkout again is a
 * new checkout, with a new key: families do send the same gift twice. Made after mount, so the
 * server and browser render the same HTML; a form sent before then is refused with
 * "reload the page" rather than placed without a key.
 */
export function CheckoutKeyInput() {
  const [key, setKey] = useState("")
  useEffect(() => setKey(crypto.randomUUID()), [])
  return <input type="hidden" name="idempotencyKey" value={key} />
}

export function SubmitButton({ children, pendingText, disabled, ...props }: ButtonProps & { pendingText?: string }) {
  const { pending } = useFormStatus()
  // `disabled` is taken out of the spread: a caller's `disabled={false}` must not switch
  // off the lock that stops a second click from sending the form again.
  return (
    <Button type="submit" {...props} disabled={pending || disabled}>
      {pending && <Loader2 className="animate-spin" />}
      {pending ? (pendingText ?? children) : children}
    </Button>
  )
}

export function FormError({ state }: { state: FormState }) {
  if (!state.error) return null
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2.5 text-sm text-red-800 ring-1 ring-inset ring-red-200">
      <AlertCircle className="mt-0.5 size-4 shrink-0" />
      <span>
        {state.error}
        {state.stepUp && (
          <>
            {" "}
            <a href={confirmHref()} className="font-medium underline">
              Enter a code
            </a>
          </>
        )}
      </span>
    </div>
  )
}

/**
 * For a form's `onReset`. React clears a form after its action runs; on an edit form
 * that loses what was just sent (dropdowns and ticked boxes came back empty), so these
 * forms keep their values instead.
 */
export const keepValuesAfterSubmit = (event: React.FormEvent<HTMLFormElement>) => event.preventDefault()

/** Shows a toast when an action succeeds and runs an optional callback (e.g. close a dialog). */
export function useActionFeedback(state: FormState, onSuccess?: () => void) {
  const callback = useRef(onSuccess)
  callback.current = onSuccess
  useEffect(() => {
    if (state.ok) {
      if (state.message) toast.success(state.message)
      callback.current?.()
    }
  }, [state])
}

export const selectClass =
  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
