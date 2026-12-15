import type { Metadata } from "next"
import Link from "next/link"
import { cookies } from "next/headers"
import { redirect } from "next/navigation"
import { MfaCodeForm } from "@/components/shared/mfa-code-form"
import { safeRedirectPath } from "@/lib/auth/redirect"
import { MFA_CHALLENGE_COOKIE, verifyMfaChallenge } from "@/lib/auth/token"
import { verifyLoginCode } from "../../actions"

export const metadata: Metadata = { title: "Two-step sign-in" }

export default async function VerifyLoginPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const { next } = await searchParams
  if (!(await verifyMfaChallenge((await cookies()).get(MFA_CHALLENGE_COOKIE)?.value))) redirect("/login")
  return (
    <>
      <h1 className="text-2xl font-semibold">Enter your code</h1>
      <p className="mt-1 text-sm text-muted-foreground">Open your authenticator app and enter the 6-digit code for DiasporaConnect.</p>
      <MfaCodeForm action={verifyLoginCode} next={safeRedirectPath(next) ?? undefined} submitLabel="Sign in" />
      <p className="mt-6 text-center text-sm text-muted-foreground">
        <Link href="/login" className="hover:underline">
          Start again
        </Link>
      </p>
    </>
  )
}
