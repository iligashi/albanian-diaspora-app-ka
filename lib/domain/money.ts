/**
 * Money as a value: an integer amount of minor units (cents for EUR) and the currency
 * it is in. Never a float, never without its currency. Every operation refuses to mix
 * currencies or produce fractional minor units, so a mistake fails loudly instead of
 * quietly charging the wrong amount.
 *
 * Plain frozen objects rather than a class, so values pass from server to client
 * components unchanged. Pure and dependency-free: safe in the browser.
 */

/** Supported currencies and their minor units. Add one here before storing amounts in it. */
export const CURRENCIES = {
  EUR: { minorDigits: 2, locale: "en-IE" },
} as const

export type Currency = keyof typeof CURRENCIES
export const CURRENCY_CODES = Object.keys(CURRENCIES) as Currency[]

/** Digits after the decimal point: 2 for EUR (cents), 0 for currencies without minor units. */
export const minorDigits = (currency: Currency): number => CURRENCIES[currency].minorDigits

/** Kosovo uses the euro; it is the platform's operating currency. */
export const DEFAULT_CURRENCY: Currency = "EUR"

export type Money = Readonly<{ amount: number; currency: Currency }>

export class MoneyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MoneyError"
  }
}

export function isCurrency(value: unknown): value is Currency {
  return typeof value === "string" && Object.hasOwn(CURRENCIES, value)
}

/** A money value from minor units. Throws on fractions, unsafe integers and unknown currencies. */
export function money(amount: number, currency: Currency = DEFAULT_CURRENCY): Money {
  if (!Number.isSafeInteger(amount)) throw new MoneyError(`Money must be a whole number of minor units, got ${amount}.`)
  if (!isCurrency(currency)) throw new MoneyError(`Unsupported currency: ${String(currency)}.`)
  return Object.freeze({ amount: amount === 0 ? 0 : amount, currency })
}

export const zero = (currency: Currency = DEFAULT_CURRENCY) => money(0, currency)

function sameCurrency(a: Money, b: Money) {
  if (a.currency !== b.currency) throw new MoneyError(`Can't combine ${a.currency} and ${b.currency}.`)
  return a.currency
}

export function add(a: Money, b: Money): Money {
  return money(a.amount + b.amount, sameCurrency(a, b))
}

export function subtract(a: Money, b: Money): Money {
  return money(a.amount - b.amount, sameCurrency(a, b))
}

/** Adds up a list; an empty list is zero in `currency`. */
export function sum(values: readonly Money[], currency: Currency = values[0]?.currency ?? DEFAULT_CURRENCY): Money {
  return values.reduce(add, zero(currency))
}

/** Multiplies by a whole number, e.g. a unit price by a quantity. */
export function times(a: Money, factor: number): Money {
  if (!Number.isSafeInteger(factor)) throw new MoneyError(`Can only multiply money by a whole number, got ${factor}.`)
  return money(a.amount * factor, a.currency)
}

export function negate(a: Money): Money {
  return money(-a.amount, a.currency)
}

/**
 * A percentage of an amount, given in basis points (250 = 2.5%), rounded half away
 * from zero to the nearest minor unit. Exact integer arithmetic: no float in between.
 */
export function percentage(a: Money, basisPoints: number): Money {
  if (!Number.isSafeInteger(basisPoints)) throw new MoneyError(`Basis points must be a whole number, got ${basisPoints}.`)
  const product = a.amount * basisPoints
  if (!Number.isSafeInteger(product)) throw new MoneyError("Amount too large to take a percentage of safely.")
  const magnitude = Math.floor((Math.abs(product) + 5_000) / 10_000)
  return money(Math.sign(product) * magnitude, a.currency)
}

export function compare(a: Money, b: Money): -1 | 0 | 1 {
  sameCurrency(a, b)
  return a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0
}

export const equals = (a: Money, b: Money) => a.currency === b.currency && a.amount === b.amount
export const isZero = (a: Money) => a.amount === 0
export const isPositive = (a: Money) => a.amount > 0
export const isNegative = (a: Money) => a.amount < 0
export const max = (a: Money, b: Money) => (compare(a, b) >= 0 ? a : b)
export const min = (a: Money, b: Money) => (compare(a, b) <= 0 ? a : b)

/** Keeps an amount within [low, high]. */
export function clamp(a: Money, low: Money, high: Money): Money {
  if (compare(low, high) > 0) throw new MoneyError("clamp: low is above high.")
  return min(max(a, low), high)
}

const formatters = new Map<string, Intl.NumberFormat>()

/** "€35.00". Division happens here, for display only. */
export function format(a: Money, locale: string = CURRENCIES[a.currency].locale): string {
  const key = `${locale}:${a.currency}`
  let formatter = formatters.get(key)
  if (!formatter) {
    const digits = minorDigits(a.currency)
    formatter = new Intl.NumberFormat(locale, { style: "currency", currency: a.currency, minimumFractionDigits: digits, maximumFractionDigits: digits })
    formatters.set(key, formatter)
  }
  return formatter.format(a.amount / 10 ** minorDigits(a.currency))
}

/** "35.00": the amount in major units as plain text, for form inputs. Built from digits, not floats. */
export function toDecimalString(a: Money): string {
  const digits = minorDigits(a.currency)
  const sign = a.amount < 0 ? "-" : ""
  const text = String(Math.abs(a.amount)).padStart(digits + 1, "0")
  return digits === 0 ? `${sign}${text}` : `${sign}${text.slice(0, -digits)}.${text.slice(-digits)}`
}

/**
 * Parses what a person typed ("12", "12.5", "12,50") into money. Returns null for
 * anything else, including negatives, thousands separators and too many decimals.
 */
export function parse(input: string | number, currency: Currency = DEFAULT_CURRENCY): Money | null {
  const digits = minorDigits(currency)
  const text = String(input).trim().replace(",", ".")
  const pattern = digits === 0 ? /^\d+$/ : new RegExp(`^\\d+(\\.\\d{1,${digits}})?$`)
  if (!pattern.test(text)) return null
  const [whole, fraction = ""] = text.split(".")
  const amount = Number(whole) * 10 ** digits + Number(fraction.padEnd(digits, "0") || "0")
  return Number.isSafeInteger(amount) ? money(amount, currency) : null
}
