import "server-only"
import { z } from "zod"
import { verifyWebhookSignature, type SignatureCheck } from "./domain/webhook-signature"
import { env } from "./env"
import { cardPayments } from "./payments"

/**
 * Webhook adapters, one per payment provider (roadmap §5.3). An adapter checks a
 * request's signature against its raw body, then names the event; separately, it
 * reads a stored payload as the provider's answer about one of our payment attempts.
 * Stored payloads are read again on every retry, so handling never depends on the
 * request that delivered them.
 */

/** What a provider says happened to one charge or refund we asked for. */
export type ProviderAnswer = {
  type: "charge" | "refund"
  ok: boolean
  /** The key we sent with the request (PaymentAttempt.idempotencyKey), when the provider echoes it. */
  idempotencyKey?: string
  providerReference?: string
  amountCents: number
  currency: string
  reason?: string
}

export type VerifiedWebhook = { eventId: string; type: string; providerReference?: string; payload: Record<string, unknown> }

export interface WebhookAdapter {
  readonly provider: string
  /** Header carrying the signature. */
  readonly signatureHeader: string
  verify(rawBody: string, signature: string | null, now?: Date): { ok: true; event: VerifiedWebhook } | { ok: false; reason: Exclude<SignatureCheck, { ok: true }>["reason"] | "invalid_body" }
  /** The answer a stored payload gives, or null for an event type nothing acts on. */
  interpret(payload: unknown): ProviderAnswer | null
}

/** The largest webhook body accepted. Provider events are a few kilobytes. */
export const MAX_WEBHOOK_BYTES = 64 * 1024

const testEvent = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  type: z.string().min(1).max(100),
  data: z
    .object({
      idempotencyKey: z.string().max(100).optional(),
      providerReference: z.string().max(100).optional(),
      amountCents: z.number().int().positive(),
      currency: z.string().regex(/^[A-Z]{3}$/),
      reason: z.string().max(500).optional(),
    })
    .passthrough(),
})

const TEST_EVENT_TYPES: Record<string, Pick<ProviderAnswer, "type" | "ok">> = {
  "charge.succeeded": { type: "charge", ok: true },
  "charge.failed": { type: "charge", ok: false },
  "refund.succeeded": { type: "refund", ok: true },
  "refund.failed": { type: "refund", ok: false },
}

/**
 * The test provider's webhooks, in the signing scheme a real provider will use
 * (lib/domain/webhook-signature.ts). Lets the inbox be exercised end to end before a
 * real provider is chosen.
 */
function testAdapter(secret: string): WebhookAdapter {
  return {
    provider: "test",
    signatureHeader: "x-test-signature",
    verify(rawBody, signature, now) {
      const check = verifyWebhookSignature({ secret, header: signature, rawBody, now })
      if (!check.ok) return check
      let parsed: z.infer<typeof testEvent>
      try {
        parsed = testEvent.parse(JSON.parse(rawBody))
      } catch {
        return { ok: false, reason: "invalid_body" }
      }
      return { ok: true, event: { eventId: parsed.id, type: parsed.type, providerReference: parsed.data.providerReference, payload: parsed } }
    },
    interpret(payload) {
      const parsed = testEvent.safeParse(payload)
      if (!parsed.success) return null
      const kind = TEST_EVENT_TYPES[parsed.data.type]
      if (!kind) return null
      const { idempotencyKey, providerReference, amountCents, currency, reason } = parsed.data.data
      return { ...kind, idempotencyKey, providerReference, amountCents, currency, reason }
    },
  }
}

/**
 * The adapter for a provider, or null when its webhooks aren't accepted here. The test
 * provider's need a secret, and are refused wherever test payments are (production
 * without the demo opt-in, threat model P1): there, no test event can settle anything.
 */
export function webhookAdapter(provider: string): WebhookAdapter | null {
  const { TEST_WEBHOOK_SECRET } = env()
  if (provider === "test" && TEST_WEBHOOK_SECRET && cardPayments() !== "unavailable") return testAdapter(TEST_WEBHOOK_SECRET)
  return null
}
