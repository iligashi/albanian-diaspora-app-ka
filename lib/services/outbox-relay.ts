import "server-only"
import type { Model, Types } from "mongoose"
import { aggregateName, type EventEnvelope } from "../domain/outbox"
import { Bill, Booking, GiftOrder, OutboxEvent, PaymentAttempt, SupportMessage } from "../models"
import { log } from "../log"

/** The models that write events into an embedded outbox. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const OUTBOX_SOURCES: Model<any>[] = [Bill, GiftOrder, Booking, PaymentAttempt, SupportMessage]

/**
 * Moves one document's outbox entries into `outboxevents`, then removes them from the
 * document. Inserting by event id first and removing second means a crash in between
 * leaves an entry that's relayed again and refused as a duplicate: never lost, never
 * doubled. Safe to run concurrently for the same document.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function relayOutboxOf(model: Model<any>, id: Types.ObjectId | string) {
  const doc = await model.findById(id).select("+outbox").lean<{ outbox?: EventEnvelope[] }>()
  let relayed = 0
  for (const event of doc?.outbox ?? []) {
    const { id: eventId, ...rest } = event
    try {
      await OutboxEvent.create({ _id: eventId, ...rest, status: "pending", nextAttemptAt: new Date() })
      relayed++
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error
    }
    await model.updateOne({ _id: id }, { $pull: { outbox: { id: eventId } } })
  }
  return relayed
}

/** Same, best effort, right after the write that produced the events: the scheduled job relays anything this misses. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function relaySoon(model: Model<any>, id: Types.ObjectId | string) {
  try {
    await relayOutboxOf(model, id)
  } catch (error) {
    log.error("outbox", "couldn't relay events; the scheduled job will", { model: model.modelName, id, error })
  }
}

/**
 * Handles one document's pending events now, best effort, so their effects don't wait
 * for the scheduled job, which retries anything that fails here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function dispatchSoon(model: Model<any>, id: Types.ObjectId | string) {
  try {
    const { dispatchEventsOf } = await import("./outbox")
    await dispatchEventsOf({ type: aggregateName(model.modelName), id: String(id) })
  } catch (error) {
    log.error("outbox", "couldn't handle events now; the scheduled job will", { model: model.modelName, id, error })
  }
}

/** Relays every outbox that still holds events. Run from the scheduled job. */
export async function relayAllOutboxes(limit = 500) {
  let relayed = 0
  for (const model of OUTBOX_SOURCES) {
    const pending = await model.find({ "outbox.id": { $exists: true } }).select("_id").limit(limit).lean<{ _id: Types.ObjectId }[]>()
    for (const { _id } of pending) relayed += await relayOutboxOf(model, _id)
  }
  return relayed
}
