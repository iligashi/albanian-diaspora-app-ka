"use client"

import { useActionState, useEffect, useId, useState } from "react"
import { toast } from "sonner"
import { Field, FormError, SubmitButton, useActionFeedback } from "@/components/shared/form"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { beginMfaSetupAction, confirmMfaSetupAction, disableMfaAction, regenerateRecoveryCodesAction } from "../account-actions"

type CodeState = { ok?: boolean; error?: string; message?: string; stepUp?: boolean; codes?: string[]; fieldErrors?: Record<string, string> }
type Status = { enabled: boolean; enabledAt: string | null; recoveryCodesLeft: number; required: boolean }

/** Two-step sign-in in Settings (DC-013): set up, new recovery codes, turn off. */
export function SecuritySection({ status }: { status: Status }) {
  const [codes, setCodes] = useState<string[] | null>(null)
  // Held here, not in <Setup>: turning it on refreshes the page, which swaps <Setup> out for
  // the "on" view before it could hand over the recovery codes.
  const [setupState, setupAction] = useActionState(confirmMfaSetupAction, {})
  const [setupCodesSaved, setSetupCodesSaved] = useState(false)
  useActionFeedback(setupState)
  if (codes) return <RecoveryCodes codes={codes} onDone={() => setCodes(null)} />
  if (setupState.codes && !setupCodesSaved) return <RecoveryCodes codes={setupState.codes} onDone={() => setSetupCodesSaved(true)} />
  if (!status.enabled) return <Setup required={status.required} state={setupState} action={setupAction} />
  return (
    <div className="space-y-5 p-5 text-sm">
      <p>
        <span className="font-medium text-emerald-700">On</span>
        {status.enabledAt && <span className="text-muted-foreground"> since {new Date(status.enabledAt).toLocaleDateString()}</span>}
        <span className="text-muted-foreground">
          {" "}
          · {status.recoveryCodesLeft} recovery {status.recoveryCodesLeft === 1 ? "code" : "codes"} left
        </span>
      </p>
      <CodeAction title="Make new recovery codes" description="The old ones stop working." action={regenerateRecoveryCodesAction} label="Make new codes" onCodes={setCodes} />
      {!status.required && <CodeAction title="Turn off two-step sign-in" description="Signing in will only need your password." action={disableMfaAction} label="Turn off" />}
    </div>
  )
}

function Setup({ required, state, action }: { required: boolean; state: CodeState; action: (formData: FormData) => void }) {
  const [begun, begin] = useActionState(beginMfaSetupAction, {})
  const setup = begun.secret && begun.uri && begun.qr ? { secret: begun.secret, uri: begun.uri, qr: begun.qr } : null

  return (
    <div className="space-y-4 p-5 text-sm">
      {required && (
        <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-900">
          Admins must use two-step sign-in. Turn it on to open the admin area.
        </p>
      )}
      <p className="text-muted-foreground">
        Signing in will also ask for a code from an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password and others), so your password alone isn&apos;t enough.
      </p>
      {!setup ? (
        <form action={begin} className="space-y-4" noValidate>
          <FormError state={begun} />
          <Field label="Your password" name="setupPassword" error={begun.fieldErrors?.currentPassword}>
            <Input id="setupPassword" name="currentPassword" type="password" autoComplete="current-password" className="max-w-xs" />
          </Field>
          <SubmitButton pendingText="Checking…">Set up two-step sign-in</SubmitButton>
        </form>
      ) : (
        <form action={action} className="space-y-4" noValidate>
          <ol className="list-decimal space-y-2 pl-5">
            <li>
              In your authenticator app, add an account and scan this code:
              <QrCode qr={setup.qr} />
              <details className="mt-1">
                <summary className="cursor-pointer text-muted-foreground">Can&apos;t scan it?</summary>
                <p className="mt-2">
                  Type in this key, or{" "}
                  <a href={setup.uri} className="font-medium text-primary underline">
                    open it in the app
                  </a>{" "}
                  if you&apos;re on your phone:
                </p>
                <code className="mt-2 block select-all break-all rounded-md bg-muted px-3 py-2 font-mono text-base tracking-wider">{setup.secret.match(/.{1,4}/g)?.join(" ")}</code>
              </details>
            </li>
            <li>Enter the 6-digit code the app shows.</li>
          </ol>
          <FormError state={state} />
          <Field label="Code from your app" name="code" error={state.fieldErrors?.code}>
            <Input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" placeholder="123456" maxLength={20} className="max-w-40" autoFocus />
          </Field>
          <SubmitButton pendingText="Checking…">Turn on</SubmitButton>
        </form>
      )}
    </div>
  )
}

type QrData = { size: number; path: string }

/** The setup QR code, drawn from path data made on the server (no outside QR service sees the secret). */
function QrCode({ qr }: { qr: QrData }) {
  return (
    <svg
      viewBox={`0 0 ${qr.size} ${qr.size}`}
      role="img"
      aria-label="QR code for your authenticator app"
      shapeRendering="crispEdges"
      className="mt-2 size-48 rounded-md border bg-white"
    >
      <path d={qr.path} fill="#000" />
    </svg>
  )
}

function CodeAction({
  title,
  description,
  action,
  label,
  onCodes,
}: {
  title: string
  description: string
  action: (state: CodeState, formData: FormData) => Promise<CodeState>
  label: string
  onCodes?: (codes: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const fieldId = useId()
  const [state, formAction] = useActionState(action, {})
  useActionFeedback(state)
  useEffect(() => {
    if (state.ok && state.codes) onCodes?.(state.codes)
  }, [state, onCodes])
  if (!open)
    return (
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        {title}
      </Button>
    )
  return (
    <form action={formAction} className="space-y-3 rounded-lg border p-4" noValidate>
      <p className="font-medium">{title}</p>
      <p className="text-muted-foreground">{description} Enter a code from your app, or a recovery code, to confirm.</p>
      <FormError state={state} />
      <Field label="Code" name={fieldId} error={state.fieldErrors?.code}>
        <Input id={fieldId} name="code" autoComplete="one-time-code" maxLength={20} className="max-w-48" autoFocus />
      </Field>
      <div className="flex gap-2">
        <SubmitButton pendingText="Checking…">{label}</SubmitButton>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  return (
    <div className="space-y-4 p-5 text-sm">
      <p className="font-medium">Save your recovery codes</p>
      <p className="text-muted-foreground">
        If you lose your phone, each of these signs you in once. Keep them somewhere safe, like a password manager. They won&apos;t be shown again.
      </p>
      <ul className="grid grid-cols-2 gap-2 rounded-md bg-muted p-4 font-mono text-base">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="flex gap-2">
        <Button
          variant="outline"
          onClick={() =>
            navigator.clipboard.writeText(codes.join("\n")).then(
              () => toast.success("Copied"),
              () => toast.error("Couldn't copy. Select them instead."),
            )
          }
        >
          Copy
        </Button>
        <Button onClick={onDone}>I&apos;ve saved them</Button>
      </div>
    </div>
  )
}
