import { DEFAULT_CURRENCY, money, subtract, sum, type Currency, type Money } from "./money"

/** A succeeded ledger row for one payment subject, as far as refunds are concerned. */
export type LedgerRow = { type: string; amountCents: number; currency?: string | null }

/**
 * What's left to refund of a subject's charge, from its succeeded ledger rows: the
 * charge less every refund of it. Null when it was never charged. Moves no money; the
 * one place this rule lives, for refund() and for anything that checks a refund.
 */
export function refundOwed(rows: readonly LedgerRow[]): Money | null {
  const charge = rows.find((r) => r.type === "charge")
  if (!charge) return null
  const refunded = sum(
    rows.filter((r) => r.type === "refund").map((r) => money(r.amountCents, currencyOf(r))),
    currencyOf(charge),
  )
  return subtract(money(charge.amountCents, currencyOf(charge)), refunded)
}

/** Rows written before currencies were stored are in the default; an unknown one is refused by money(). */
const currencyOf = (row: LedgerRow) => (row.currency ?? DEFAULT_CURRENCY) as Currency
