"use client"

import { useActionState, useState } from "react"
import { CheckoutKeyInput, Field, FormError, SubmitButton, selectClass } from "@/components/shared/form"
import { PaymentOptions } from "@/components/shared/payment-options"
import { PaymentModeNote, PriceBreakdown } from "@/components/shared/primitives"
import { Input } from "@/components/ui/input"
import { BILL_CATEGORIES, BILL_PROVIDERS, getBillProvider } from "@/lib/domain/catalog"
import { format, parse } from "@/lib/domain/money"
import { quoteBill } from "@/lib/domain/pricing"
import { humanize } from "@/lib/utils"
import type { RecipientOption } from "@/lib/recipient-options"
import type { CheckoutOptions } from "@/lib/checkout-options"
import { payBillAction } from "../../customer-actions"

export function BillForm({ recipients, checkout }: { recipients: RecipientOption[]; checkout: CheckoutOptions }) {
  const [state, action] = useActionState(payBillAction, {})
  const v = state.values ?? {}
  const e = state.fieldErrors ?? {}
  const [provider, setProvider] = useState(v.provider ?? "")
  const [amount, setAmount] = useState(v.amount ?? "")

  // The same quote the server charges (lib/domain/pricing.ts); bills are in euros.
  const parsed = parse(amount, "EUR")
  const price = parsed && parsed.amount > 0 ? quoteBill(parsed) : null
  const accountLabel = getBillProvider(provider)?.accountLabel ?? "Account number"

  return (
    <form action={action} className="grid gap-6 lg:grid-cols-[1fr_320px]" noValidate>
      <CheckoutKeyInput />
      <div className="space-y-5 rounded-xl border bg-card p-5 sm:p-6">
        <FormError state={state} />
        <Field label="Whose household is this for?" name="recipientId" error={e.recipientId}>
          <select id="recipientId" name="recipientId" defaultValue={v.recipientId ?? recipients[0]?.id} className={selectClass}>
            {recipients.map((r) => (
              <option key={r.id} value={r.id}>
                {r.fullName} — {r.city}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Provider" name="provider" error={e.provider}>
          <select id="provider" name="provider" value={provider} onChange={(ev) => setProvider(ev.target.value)} className={selectClass}>
            <option value="" disabled>
              Choose a provider…
            </option>
            {BILL_CATEGORIES.map((cat) => (
              <optgroup key={cat} label={humanize(cat)}>
                {BILL_PROVIDERS.filter((p) => p.category === cat).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </Field>
        {provider === "other" && (
          <Field label="Provider name" name="otherProvider" error={e.otherProvider} hint="Who the bill is from, so we know whom to pay">
            <Input id="otherProvider" name="otherProvider" defaultValue={v.otherProvider} maxLength={80} autoComplete="off" />
          </Field>
        )}
        <div className="grid gap-5 sm:grid-cols-2">
          <Field label={accountLabel} name="accountNumber" error={e.accountNumber} hint="Exactly as it appears on the bill">
            <Input id="accountNumber" name="accountNumber" defaultValue={v.accountNumber} autoComplete="off" />
          </Field>
          <Field label="Billing period" name="period" error={e.period} hint="Optional, e.g. October 2026">
            <Input id="period" name="period" defaultValue={v.period} />
          </Field>
        </div>
        <Field label="Amount (EUR)" name="amount" error={e.amount}>
          <div className="relative">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">€</span>
            <Input
              id="amount"
              name="amount"
              inputMode="decimal"
              placeholder="0.00"
              className="pl-7"
              value={amount}
              onChange={(ev) => setAmount(ev.target.value)}
            />
          </div>
        </Field>
      </div>

      <aside className="h-fit space-y-4 rounded-xl border bg-card p-5 lg:sticky lg:top-24">
        <h2 className="text-sm font-semibold">Summary</h2>
        <PriceBreakdown
          lines={[
            ["Bill amount", price ? format(price.subtotal) : "—"],
            ["Service fee", price ? format(price.fee) : "—"],
          ]}
          total={price ? format(price.total) : "—"}
        />
        <PaymentOptions checkout={checkout} totalCents={price?.total.amount ?? null} kind="bill" values={v} errors={e} />
        <PaymentModeNote mode={checkout.cardPayments} />
        <SubmitButton className="w-full" pendingText="Processing payment…">
          Pay {price ? format(price.total) : ""}
        </SubmitButton>
        <p className="text-xs text-muted-foreground">If we can&apos;t pay the provider, you&apos;re refunded in full.</p>
      </aside>
    </form>
  )
}
