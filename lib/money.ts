import { DEFAULT_CURRENCY, format, money, parse, type Currency } from "./domain/money"

/**
 * App-facing money helpers. Stored amounts are integer minor units (the `…Cents`
 * fields) with the record's `currency` next to them; the arithmetic lives in the
 * Money value object (lib/domain/money.ts); prices and fees in lib/domain/pricing.ts.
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
