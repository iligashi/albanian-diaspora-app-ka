import { clamp, DEFAULT_CURRENCY, format, money, parse, percentage, type Currency, type Money } from "./domain/money"

/**
 * App-facing money helpers. Stored amounts are integer minor units (the `…Cents`
 * fields) with the record's `currency` next to them; the arithmetic lives in the
 * Money value object (lib/domain/money.ts).
 */
export { DEFAULT_CURRENCY }

/** "€35.99" for an amount in minor units. */
export function formatMoney(minorUnits: number, currency: Currency = DEFAULT_CURRENCY) {
  return format(money(minorUnits, currency))
}

/** Parses user input such as "12", "12.5" or "12,50" into minor units. Returns null when invalid. */
export function parseMoneyToCents(input: string | number, currency: Currency = DEFAULT_CURRENCY): number | null {
  return parse(input, currency)?.amount ?? null
}

/**
 * Service fee charged on top of every bill payment, gift order and booking:
 * 2.5% of the subtotal, at least €0.99 and at most €9.99. Each currency needs its
 * own bounds, so adding a currency without them is a type error, not a guess.
 */
const SERVICE_FEE = {
  basisPoints: 250,
  bounds: { EUR: { minimum: 99, maximum: 999 } } satisfies Record<Currency, { minimum: number; maximum: number }>,
}

export function serviceFee(subtotal: Money): Money {
  const { minimum, maximum } = SERVICE_FEE.bounds[subtotal.currency]
  return clamp(percentage(subtotal, SERVICE_FEE.basisPoints), money(minimum, subtotal.currency), money(maximum, subtotal.currency))
}

/** The service fee for a subtotal in minor units; for forms and other callers without a Money value. */
export function serviceFeeCents(subtotalMinorUnits: number, currency: Currency = DEFAULT_CURRENCY) {
  return serviceFee(money(subtotalMinorUnits, currency)).amount
}
