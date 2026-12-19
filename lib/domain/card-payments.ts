import type { AppEnv } from "./app-env"

/**
 * Whether checkout can take card payments (review finding DC-005).
 * - live: production, with a provider that moves real money.
 * - test: any other environment, with a provider that moves none (the test provider,
 *   which approves everything; later, a real provider's sandbox).
 * - unavailable: the two don't match, so checkout refuses card payments rather than
 *   take them. Production never takes simulated payments, which would be orders paid
 *   with no money (threat model P1), and no setting changes that. A demo or staging
 *   site never takes real ones.
 */
export type CardPayments = "live" | "test" | "unavailable"

export function cardPaymentsMode(config: { appEnv: AppEnv; providerIsTest: boolean }): CardPayments {
  if (config.appEnv === "production") return config.providerIsTest ? "unavailable" : "live"
  return config.providerIsTest ? "test" : "unavailable"
}

export const CARD_PAYMENTS_UNAVAILABLE = "Card payments aren't available yet, so nothing was charged."

/**
 * How a kind of payment works here, in the words the app shows (roadmap DC-00): it moves
 * real money (live), a person does it by hand (manual), it moves none (simulated), or it
 * can't be done (unavailable). Nothing may be shown as live unless it is.
 */
export type PaymentCapability = "live" | "manual" | "simulated" | "unavailable"

export const PAYMENT_CAPABILITY_LABELS: Record<PaymentCapability, string> = {
  live: "Live",
  manual: "Manual",
  simulated: "Simulated",
  unavailable: "Unavailable",
}

/** What card payments are, from the checkout mode. */
export const CARD_CAPABILITY: Record<CardPayments, PaymentCapability> = { live: "live", test: "simulated", unavailable: "unavailable" }

/** The card choice at checkout, said so it can't be taken for a real charge when it isn't one. */
export const CARD_OPTION_DETAIL: Record<CardPayments, string> = {
  live: "Charged when you confirm",
  test: "Simulated: approved at once, no money moves",
  unavailable: "Not available yet",
}

/** Providers that move no money (lib/payments.ts `isTest`); their charges and refunds are labelled simulated. */
const SIMULATED_PROVIDERS: ReadonlySet<string> = new Set(["test"])
export const isSimulatedProvider = (provider: string) => SIMULATED_PROVIDERS.has(provider)

export type PaymentCapabilityRow = { what: string; capability: PaymentCapability; detail: string }

/**
 * Every way money moves in the app and how it works right now, for the admin overview.
 * Wallets and bills are listed only while their feature is on.
 */
export function paymentCapabilities(mode: CardPayments, features: { wallets: boolean; bills: boolean }): PaymentCapabilityRow[] {
  const card = CARD_CAPABILITY[mode]
  const unavailable = "This deployment and its payment provider don't agree on whether money moves, so none is taken."
  const rows: PaymentCapabilityRow[] = [
    {
      what: "Card payments at checkout",
      capability: card,
      detail: { live: "Charged through the payment provider.", simulated: "The test provider approves every charge at once. No money moves.", unavailable, manual: "" }[card],
    },
    {
      what: "Refunds to card",
      capability: card,
      detail: { live: "Sent back through the payment provider.", simulated: "They reverse simulated charges. No money moves.", unavailable, manual: "" }[card],
    },
  ]
  if (features.wallets) {
    rows.push({
      what: "Wallet top-ups",
      capability: card,
      detail: { live: "Charged to the card, then added to the wallet.", simulated: "They use the same simulated card payments. No money moves.", unavailable, manual: "" }[card],
    })
  }
  if (features.bills) rows.push({ what: "Paying bills to providers", capability: "manual", detail: "Support pays each provider by hand and records their receipt. Nothing is paid automatically." })
  return rows
}
