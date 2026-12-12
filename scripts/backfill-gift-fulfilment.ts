/**
 * One-off, idempotent (roadmap task 16): splits the single `status` of gift orders
 * placed before payment and fulfilment were separated into `paymentStatus` and
 * `fulfilmentStatus` (lib/domain/gift-status-migration.ts), then removes `status`.
 * Cancelled and rejected orders count as refunded only if the ledger holds a
 * successful refund for them.
 *
 * Old order events keep their original statuses ("placed", "out_for_delivery"):
 * they are the history, and the pages read them as they are.
 *
 * Run it right after deploying task 16: until it has run, old orders have no payment
 * or fulfilment status and don't show up in shop and support queues.
 *
 * Usage: npm run backfill:fulfilment            (reports what it would change)
 *        npm run backfill:fulfilment -- --apply (changes it)
 *
 * Reads .env.local / .env automatically. Safe to run more than once.
 */
import mongoose from "mongoose"
import { LEGACY_GIFT_STATUSES, splitLegacyGiftStatus, type LegacyGiftStatus } from "../lib/domain/gift-status-migration"
import { GiftOrder, Transaction } from "../lib/models"

for (const file of [".env.local", ".env"]) {
  try {
    process.loadEnvFile(file)
  } catch {
    // file is optional
  }
}

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri || uri === "memory") throw new Error("Set MONGODB_URI to a real database.")
  const apply = process.argv.includes("--apply")
  await mongoose.connect(uri)

  const collection = (GiftOrder as unknown as mongoose.Model<unknown>).collection
  const legacy = await collection
    .find({ paymentStatus: { $exists: false } }, { projection: { status: 1 } })
    .toArray()
  const refunded = new Set(
    (await Transaction.find({ subjectKind: "gift", type: "refund", status: "succeeded", subjectId: { $in: legacy.map((o) => o._id) } }).select("subjectId").lean()).map((t) =>
      t.subjectId.toString(),
    ),
  )

  const counts = new Map<string, number>()
  const unknown: string[] = []
  const updates = legacy.flatMap((order) => {
    const status = order.status as LegacyGiftStatus
    if (!LEGACY_GIFT_STATUSES.includes(status)) {
      unknown.push(`${order._id} (${String(status)})`)
      return []
    }
    const split = splitLegacyGiftStatus(status, refunded.has(order._id.toString()))
    const key = `${status} → ${split.paymentStatus}${split.fulfilmentStatus ? ` + ${split.fulfilmentStatus}` : ""}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    return [{ updateOne: { filter: { _id: order._id, paymentStatus: { $exists: false } }, update: { $set: split, $unset: { status: "" } } } }]
  })

  for (const [key, n] of counts) console.info(`${key}: ${n}`)
  if (unknown.length) console.warn(`Skipped, status not recognised: ${unknown.join(", ")}`)
  if (apply && updates.length) await collection.bulkWrite(updates)
  console.info(`GiftOrder: ${updates.length} to split${apply ? " → done" : ""}`)
  if (!apply) console.info("Dry run. Re-run with --apply to write.")
  await mongoose.disconnect()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
