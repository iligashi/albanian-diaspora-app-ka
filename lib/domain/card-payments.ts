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
