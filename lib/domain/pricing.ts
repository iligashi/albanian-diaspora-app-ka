import { add, clamp, money, MoneyError, percentage, sum, times, type Currency, type Money } from "./money"

/**
 * The one place prices are worked out. Checkout forms, the order services and the
 * seed data all call these functions, so the price a customer is shown is the price
 * they are charged. Pure and free of server imports: it runs in the browser too.
 */

/**
 * The service fee charged on top of every order: a percentage of the subtotal
 * between a minimum and a maximum. Bump `version` whenever any number here changes;
 * orders store the rule they were priced with, so old receipts stay explainable.
 */
export const FEE_POLICY = {
  version: "2026-01",
  basisPoints: 250,
  // Each currency needs its own bounds, so adding a currency without them is a type error.
  bounds: { EUR: { minimum: 99, maximum: 999 } } satisfies Record<Currency, { minimum: number; maximum: number }>,
} as const

/** The fee rule an order was priced with, as stored on the order. */
export type FeeRule = Readonly<{
  version: string
  basisPoints: number
  minimumCents: number
  maximumCents: number
}>

export function feeRuleFor(currency: Currency): FeeRule {
  const { minimum, maximum } = FEE_POLICY.bounds[currency]
  return { version: FEE_POLICY.version, basisPoints: FEE_POLICY.basisPoints, minimumCents: minimum, maximumCents: maximum }
}

/** The service fee for a subtotal: the percentage, rounded half-up, kept within the bounds. */
export function serviceFee(subtotal: Money): Money {
  const rule = feeRuleFor(subtotal.currency)
  return clamp(percentage(subtotal, rule.basisPoints), money(rule.minimumCents, subtotal.currency), money(rule.maximumCents, subtotal.currency))
}

/** Most of one product a single gift order can contain. */
export const MAX_GIFT_QUANTITY = 20

export type QuoteLine = Readonly<{ label: string; unitPrice: Money; quantity: number; amount: Money }>

export type Quote = Readonly<{
  lines: readonly QuoteLine[]
  subtotal: Money
  fee: Money
  total: Money
  feeRule: FeeRule
}>

/** Prices one or more lines: each line is unit price × quantity, then the fee on the subtotal. */
export function quote(lines: ReadonlyArray<{ label: string; unitPrice: Money; quantity: number }>): Quote {
  if (lines.length === 0) throw new MoneyError("A quote needs at least one line.")
  const currency = lines[0].unitPrice.currency
  const priced = lines.map((line) => {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) throw new MoneyError(`Quantity must be a whole number of at least 1, got ${line.quantity}.`)
    if (line.unitPrice.amount < 0) throw new MoneyError("A price can't be negative.")
    return Object.freeze({ ...line, amount: times(line.unitPrice, line.quantity) })
  })
  // `sum` refuses lines in another currency.
  const subtotal = sum(
    priced.map((line) => line.amount),
    currency,
  )
  const fee = serviceFee(subtotal)
  return Object.freeze({ lines: Object.freeze(priced), subtotal, fee, total: add(subtotal, fee), feeRule: feeRuleFor(currency) })
}

/** A gift order: `quantity` of one product. */
export function quoteGift(product: { name: string; unitPrice: Money }, quantity: number): Quote {
  if (quantity > MAX_GIFT_QUANTITY) throw new MoneyError(`At most ${MAX_GIFT_QUANTITY} of one product per order.`)
  return quote([{ label: product.name, unitPrice: product.unitPrice, quantity }])
}

/** A service booking: one visit at the offering's price. */
export function quoteBooking(offering: { title: string; price: Money }): Quote {
  return quote([{ label: offering.title, unitPrice: offering.price, quantity: 1 }])
}

/** A utility bill: the amount owed to the provider. */
export function quoteBill(amount: Money): Quote {
  return quote([{ label: "Bill amount", unitPrice: amount, quantity: 1 }])
}

/**
 * The quantity a checkout form should price while the customer is still typing:
 * anything that isn't a valid quantity yet is shown as 1. The server validates the
 * real value before it prices the order.
 */
export function previewQuantity(input: number) {
  return Number.isSafeInteger(input) && input >= 1 && input <= MAX_GIFT_QUANTITY ? input : 1
}

/** The fields every order stores from its quote: fee, total, currency and the fee rule. */
export function quoteTotals(q: Quote) {
  return { feeCents: q.fee.amount, totalCents: q.total.amount, currency: q.total.currency, feeRule: q.feeRule }
}
