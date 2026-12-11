/**
 * Whether checkout can take card payments.
 * - live: a real provider is configured.
 * - test: the test provider, which approves everything and moves no money.
 * - unavailable: the test provider in production. It is refused so a production
 *   deployment can't accept orders without taking payment (threat model P1),
 *   unless a demo deployment opts in with ALLOW_TEST_PAYMENTS=true.
 */
export type CardPayments = "live" | "test" | "unavailable"

export function cardPaymentsMode(config: { provider: string; nodeEnv: string; allowTestInProduction: boolean }): CardPayments {
  if (config.provider !== "test") return "live"
  return config.nodeEnv === "production" && !config.allowTestInProduction ? "unavailable" : "test"
}

export const CARD_PAYMENTS_UNAVAILABLE = "Card payments aren't available yet, so nothing was charged."
