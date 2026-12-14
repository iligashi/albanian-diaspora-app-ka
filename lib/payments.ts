import "server-only"
import { randomUUID } from "node:crypto"
import type { Money } from "./domain/money"
import { CARD_PAYMENTS_UNAVAILABLE, cardPaymentsMode, type CardPayments } from "./domain/card-payments"
import { env } from "./env"

/**
 * Payment provider boundary. The rest of the app only talks to this interface,
 * so adding Stripe means writing one more implementation (plus a webhook that
 * confirms asynchronous charges); no order code changes.
 */
export type ChargeResult = { ok: true; providerReference: string } | { ok: false; reason: string }

export interface PaymentProvider {
  readonly name: string
  readonly isTest: boolean
  /**
   * The amount carries its currency, so a provider can never be asked to charge "3599" of an unknown currency.
   * `idempotencyKey` identifies this one attempt: a provider that supports it must not move money twice for the same key.
   */
  charge(input: { amount: Money; description: string; reference: string; customerId: string; idempotencyKey: string }): Promise<ChargeResult>
  refund(input: { providerReference: string; amount: Money; idempotencyKey: string }): Promise<ChargeResult>
}

/** Approves every charge instantly. No money moves. Clearly labelled as test mode in the UI. */
const testProvider: PaymentProvider = {
  name: "test",
  isTest: true,
  async charge() {
    return { ok: true, providerReference: `test_ch_${randomUUID().slice(0, 12)}` }
  },
  async refund() {
    return { ok: true, providerReference: `test_re_${randomUUID().slice(0, 12)}` }
  },
}

/** The test provider in production without the demo opt-in: refuses every charge. Refunds still work, since they only reverse test charges. */
const refusingTestProvider: PaymentProvider = {
  ...testProvider,
  async charge() {
    return { ok: false, reason: CARD_PAYMENTS_UNAVAILABLE }
  },
}

export function cardPayments(): CardPayments {
  const { PAYMENT_PROVIDER, NODE_ENV, ALLOW_TEST_PAYMENTS } = env()
  return cardPaymentsMode({ provider: PAYMENT_PROVIDER, nodeEnv: NODE_ENV, allowTestInProduction: ALLOW_TEST_PAYMENTS })
}

export function paymentProvider(): PaymentProvider {
  switch (env().PAYMENT_PROVIDER) {
    case "test":
      return cardPayments() === "unavailable" ? refusingTestProvider : testProvider
  }
}
