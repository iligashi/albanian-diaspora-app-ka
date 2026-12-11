import type { Metadata } from "next"
import { PageHeader, Section } from "@/components/shared/primitives"
import { requireUser } from "@/lib/auth/session"
import { isEnabled } from "@/lib/features"
import { User } from "@/lib/models"
import { formatMoney } from "@/lib/money"
import { ensureReferralCode, REFERRAL_BONUS } from "@/lib/services/wallet"
import { InviteLink } from "./invite-link"
import { PasswordForm, ProfileForm } from "./settings-forms"

export const metadata: Metadata = { title: "Settings" }

export default async function SettingsPage() {
  const current = await requireUser()
  const user = await User.findById(current.id).lean()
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
      </div>
    </>
  )
}
