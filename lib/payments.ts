import "server-only"
import { randomUUID } from "node:crypto"
import type { Money } from "./domain/money"
import { CARD_PAYMENTS_UNAVAILABLE, cardPaymentsMode, type CardPayments } from "./domain/card-payments"
import { env, type Env } from "./env"

/**
 * Payment provider boundary. The rest of the app only talks to this interface,
 * so adding Stripe means writing one more implementation (plus a webhook that
 * confirms asynchronous charges); no order code changes.
 */
export type ChargeResult = { ok: true; providerReference: string } | { ok: false; reason: string }

export interface PaymentProvider {
  readonly name: string
  /**
   * Moves no real money: the test provider, or a real provider's sandbox. Production
   * refuses such a provider, and every other environment refuses any other one
   * (lib/domain/card-payments.ts).
   */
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

/** Every provider the app can use, by PAYMENT_PROVIDER. env() refuses any other name. */
const PROVIDERS: Record<Env["PAYMENT_PROVIDER"], PaymentProvider> = { test: testProvider }

/** The provider, refusing every charge. Refunds still reach it: they only reverse its own earlier charges. */
function refusingCharges(provider: PaymentProvider): PaymentProvider {
  return {
    name: provider.name,
    isTest: provider.isTest,
    charge: async () => ({ ok: false, reason: CARD_PAYMENTS_UNAVAILABLE }),
    refund: (input) => provider.refund(input),
  }
}

/** Whether checkout can take card payments here: the environment and the provider must agree on whether money moves. */
export function cardPayments(): CardPayments {
  const { APP_ENV, PAYMENT_PROVIDER } = env()
  return cardPaymentsMode({ appEnv: APP_ENV, providerIsTest: PROVIDERS[PAYMENT_PROVIDER].isTest })
}

/** The configured provider, refusing every charge where checkout can't take card payments. */
export function paymentProvider(): PaymentProvider {
  const provider = PROVIDERS[env().PAYMENT_PROVIDER]
  return cardPayments() === "unavailable" ? refusingCharges(provider) : provider
}
