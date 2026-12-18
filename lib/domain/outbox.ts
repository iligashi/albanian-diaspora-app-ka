import { randomUUID } from "node:crypto"

/**
 * Event envelope (roadmap §6.2). Events are past-tense facts about one aggregate,
 * carrying stable ids and only the data consumers need: never card data, secrets or
 * personal details beyond what an order reference already reveals.
 */
export type EventEnvelope = {
  /** `evt_…`; unique, so relaying the same event twice stores it once. */
  id: string
  /** `<aggregate>.<fact>`, e.g. `gift_order.paid`, `payment.succeeded`. */
  type: string
  version: number
  occurredAt: Date
  /** The module that produced it. */
  producer: "orders" | "payments" | "support"
  aggregate: { type: string; id: string }
  correlationId: string
  causationId?: string
  data: Record<string, string | number | boolean | null>
}

/** The aggregate name an order model's events use: GiftOrder → gift_order. */
export function aggregateName(modelName: string) {
  return modelName.replace(/(?<=[a-z0-9])([A-Z])/g, "_$1").toLowerCase()
}

export function newEvent(input: Omit<EventEnvelope, "id" | "version" | "occurredAt"> & { version?: number; occurredAt?: Date }): EventEnvelope {
  if (!/^[a-z_]+\.[a-z_]+$/.test(input.type)) throw new Error(`Event type "${input.type}" must look like aggregate.fact`)
  return { id: `evt_${randomUUID().replaceAll("-", "")}`, version: 1, occurredAt: new Date(), ...input }
}

/** The fact a settled payment attempt announces. */
export function paymentEventType(attempt: { type: "charge" | "refund"; status: "succeeded" | "failed" }) {
  return `${attempt.type === "refund" ? "refund" : "payment"}.${attempt.status}`
}

/**
 * Delay before retrying work that failed `attempts` times (an outbox consumer, a
 * provider event): 1, 2, 4… minutes, capped at an hour, with jitter.
 */
export function retryDelayMs(attempts: number, random = Math.random) {
  const base = Math.min(60, 2 ** Math.max(0, attempts - 1)) * 60_000
  return Math.round(base * (0.8 + 0.4 * random()))
}
