import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { PageHeader } from "@/components/shared/primitives"
import { MfaCodeForm } from "@/components/shared/mfa-code-form"
import { safeRedirectPath } from "@/lib/auth/redirect"
import { requireUser } from "@/lib/auth/session"
import { confirmIdentityAction } from "../account-actions"

export const metadata: Metadata = { title: "Confirm it's you" }

/** Step-up (DC-013): a fresh code before actions that move money or change who can do what. */
export default async function ConfirmPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const user = await requireUser()
  const next = safeRedirectPath((await searchParams).next) ?? undefined
  if (!user.mfaEnabled) redirect(next ?? "/settings#security")
  return (
    <>
      <PageHeader title="Confirm it's you" description="Refunds, cancellations and account changes need a fresh code. You won't be asked again for 15 minutes." />
      <div className="max-w-sm">
        <MfaCodeForm action={confirmIdentityAction} next={next} submitLabel="Confirm" />
      </div>
    </>
  )
}
