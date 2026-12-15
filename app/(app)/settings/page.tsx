import type { Metadata } from "next"
import { PageHeader, Section } from "@/components/shared/primitives"
import { requireUser } from "@/lib/auth/session"
import { describeUserAgent } from "@/lib/domain/user-agent"
import { isEnabled } from "@/lib/features"
import { User } from "@/lib/models"
import { formatMoney } from "@/lib/money"
import { adminMfaRequired, mfaStatus } from "@/lib/services/mfa"
import { openSessions } from "@/lib/services/sessions"
import { ensureReferralCode, REFERRAL_BONUS } from "@/lib/services/wallet"
import { formatDateTime } from "@/lib/utils"
import { InviteLink } from "./invite-link"
import { SecuritySection } from "./security-section"
import { EndOtherSessionsButton, EndSessionButton } from "./session-buttons"
import { PasswordForm, ProfileForm } from "./settings-forms"

export const metadata: Metadata = { title: "Settings" }

export default async function SettingsPage() {
  const current = await requireUser()
  const [user, sessions, mfa] = await Promise.all([User.findById(current.id).lean(), openSessions(current.id), mfaStatus(current.id)])
  if (!user) return null
  // Referral credit is paid into wallets, so the invite link only shows while wallets are on.
  const code = user.role === "customer" && isEnabled("wallets") ? await ensureReferralCode(current.id) : null

  return (
    <>
      <PageHeader title="Settings" description={user.email} />
      <div className="grid max-w-2xl gap-6">
        <Section title="Profile">
          <ProfileForm
            values={{ firstName: user.firstName, lastName: user.lastName, phone: user.phone ?? "", country: user.country ?? "" }}
            showCountry={user.role === "customer"}
          />
        </Section>
        {code && (
          <section id="invite" className="scroll-mt-24 rounded-xl border bg-card">
            <header className="border-b px-5 py-3.5">
              <h2 className="text-sm font-semibold">Invite family and friends</h2>
            </header>
            <div className="space-y-3 p-5 text-sm">
              <p className="text-muted-foreground">
                When someone joins with your link and makes their first payment, you both get {formatMoney(REFERRAL_BONUS.amount, REFERRAL_BONUS.currency)} in your wallet.
              </p>
              <InviteLink code={code} />
            </div>
          </section>
        )}
        <Section title="Password">
          <PasswordForm />
        </Section>
        <section id="security" className="scroll-mt-24 rounded-xl border bg-card">
          <header className="border-b px-5 py-3.5">
            <h2 className="text-sm font-semibold">Two-step sign-in</h2>
          </header>
          <SecuritySection
            status={{ ...mfa, enabledAt: mfa.enabledAt?.toISOString() ?? null, required: current.role === "admin" && adminMfaRequired() }}
          />
        </section>
        <Section title="Where you're signed in" action={sessions.length > 1 ? <EndOtherSessionsButton /> : undefined}>
          <ul className="divide-y">
            {sessions.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-4 px-5 py-3 text-sm">
                <div className="min-w-0">
                  <p className="font-medium">
                    {describeUserAgent(s.userAgent)}
                    {s.id === current.sessionId && <span className="ml-2 text-xs font-normal text-primary">This browser</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Signed in {formatDateTime(s.startedAt)} · last active {formatDateTime(s.lastSeenAt)}
                  </p>
                </div>
                {s.id !== current.sessionId && <EndSessionButton sessionId={s.id} />}
              </li>
            ))}
          </ul>
          <p className="border-t px-5 py-3 text-xs text-muted-foreground">Changing your password signs you out everywhere else too.</p>
        </Section>
      </div>
    </>
  )
}
