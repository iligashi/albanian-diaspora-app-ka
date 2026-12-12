/**
 * One-off, idempotent (roadmap task 18): prepares existing bookings for the
 * one-open-booking-per-slot unique index and then builds it.
 *
 * 1. Bookings that hold a slot but whose date isn't stored as 12:00 UTC on its Kosovo
 *    day (some recurring plans stored midnight) are moved to that form, so the same
 *    day compares equal.
 * 2. Slots held by more than one open booking are listed. They can't be fixed
 *    automatically: support cancels (and refunds) all but one, then runs this again.
 *    The index is not built while any remain.
 * 3. With --apply and no clashes left, the index is built.
 *
 * Mongoose would try to build the index by itself when the app starts, but quietly
 * fails if clashes exist; run this right after deploying task 18 to know it's there.
 *
 * Usage: npm run db:booking-slots            (reports)
 *        npm run db:booking-slots -- --apply (normalises dates, builds the index)
 *
 * Reads .env.local / .env automatically. Safe to run more than once.
 */
import mongoose from "mongoose"
import { kosovoDay } from "../lib/domain/deadlines"
import { SLOT_HOLDING_BOOKING } from "../lib/domain/workflow"
import { Booking, BOOKING_SLOT_INDEX } from "../lib/models"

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
  // This script decides when the index is built.
  mongoose.set("autoIndex", false)
  await mongoose.connect(uri)
  const collection = (Booking as unknown as mongoose.Model<unknown>).collection
  const holding = { status: { $in: [...SLOT_HOLDING_BOOKING] } }

  const open = await collection.find(holding, { projection: { date: 1 } }).toArray()
  const dates = open.flatMap((b) => {
    const day = kosovoDay(b.date as Date)
    return day.getTime() === (b.date as Date).getTime() ? [] : [{ updateOne: { filter: { _id: b._id, date: b.date }, update: { $set: { date: day } } } }]
  })
  console.info(`Open bookings: ${open.length}; dates to normalise: ${dates.length}${apply && dates.length ? " → done" : ""}`)
  if (apply && dates.length) await collection.bulkWrite(dates)

  // After normalising (or as it would be, in a dry run): which slots have more than one open booking?
  const clashes = await collection
    .aggregate<{ _id: { vendor: unknown; day: string; timeSlot: string }; references: string[] }>([
      { $match: holding },
      { $group: { _id: { vendor: "$vendor", day: { $dateToString: { date: "$date", format: "%Y-%m-%d", timezone: "Europe/Belgrade" } }, timeSlot: "$timeSlot" }, references: { $push: "$reference" } } },
      { $match: { "references.1": { $exists: true } } },
    ])
    .toArray()
  for (const c of clashes) console.warn(`Clash: ${c._id.day} ${c._id.timeSlot}, provider ${String(c._id.vendor)}: ${c.references.join(", ")}`)

  const existing = (await collection.indexes()).some((i) => i.name === BOOKING_SLOT_INDEX)
  if (existing) console.info(`Index ${BOOKING_SLOT_INDEX}: present`)
  else if (clashes.length) console.warn(`Index ${BOOKING_SLOT_INDEX}: not built. Resolve the ${clashes.length} clash(es) above, then run again.`)
  else if (apply) {
    await Booking.createIndexes()
    console.info(`Index ${BOOKING_SLOT_INDEX}: built`)
  } else console.info(`Index ${BOOKING_SLOT_INDEX}: missing, will be built with --apply`)

  if (!apply) console.info("Dry run. Re-run with --apply to write.")
  await mongoose.disconnect()
  if (clashes.length && !existing) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
