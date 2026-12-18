"use client"

import { useActionState, useState } from "react"
import { Field, FormError, SubmitButton } from "@/components/shared/form"
import { Input } from "@/components/ui/input"

type State = { error?: string; fieldErrors?: Record<string, string> }

/** Asks for a code from the authenticator app, or a recovery code instead. */
export function MfaCodeForm({ action, next, submitLabel }: { action: (state: State, formData: FormData) => Promise<State>; next?: string; submitLabel: string }) {
  const [state, formAction] = useActionState(action, {})
  return (
    <form action={formAction} className="mt-6 space-y-4" noValidate>
      {next && <input type="hidden" name="next" value={next} />}
      <FormError state={state} />
      <MfaCodeFields error={state.fieldErrors?.code} />
      <SubmitButton className="w-full" pendingText="Checking…">
        {submitLabel}
      </SubmitButton>
    </form>
  )
}

/** The code field (`code`), with a switch to a recovery code for someone who lost their phone. */
export function MfaCodeFields({ error }: { error?: string }) {
  const [recovery, setRecovery] = useState(false)
  return (
    <>
      <Field label={recovery ? "Recovery code" : "Code from your authenticator app"} name="code" error={error}>
        <Input
          key={recovery ? "recovery" : "app"}
          id="code"
          name="code"
          autoComplete="one-time-code"
          inputMode={recovery ? "text" : "numeric"}
          placeholder={recovery ? "XXXXX-XXXXX" : "123456"}
          maxLength={20}
          autoFocus
          required
        />
      </Field>
      <button type="button" className="w-full text-center text-sm text-muted-foreground hover:text-foreground hover:underline" onClick={() => setRecovery(!recovery)}>
        {recovery ? "Use a code from your app instead" : "Lost your phone? Use a recovery code"}
      </button>
    </>
  )
}
