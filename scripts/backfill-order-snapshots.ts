/**
 * One-off, idempotent (roadmap task 14): copies the shop name onto gift orders and
 * bookings, and the provider name onto bills, for orders placed before those names
 * were saved with the order. Uses today's names, which is the best record there is.
 *
 * It deliberately does not fill in product descriptions or a family member's notes
 * on old orders: today's values may differ from what was ordered, and an absent field
 * is more honest than a wrong one.
 *
 * Usage: npm run backfill:snapshots            (reports what it would change)
 *        npm run backfill:snapshots -- --apply (changes it)
 *
 * Reads .env.local / .env automatically. Safe to run more than once. Writes through the
 * driver because the order fields are immutable in Mongoose.
 */
import mongoose from "mongoose"
import { BILL_PROVIDERS } from "../lib/domain/catalog"
import { Bill, Booking, GiftOrder, Vendor } from "../lib/models"

for (const file of [".env.local", ".env"]) {
  try {
    process.loadEnvFile(file)
  } catch {
    // file is optional
  }
}

const missing = (field: string) => ({ $or: [{ [field]: { $exists: false } }, { [field]: null }, { [field]: "" }] })

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri || uri === "memory") throw new Error("Set MONGODB_URI to a real database.")
  const apply = process.argv.includes("--apply")
  await mongoose.connect(uri)

  const vendors = await Vendor.find().select("businessName").lean()
  for (const [name, model] of [
    ["GiftOrder", GiftOrder],
    ["Booking", Booking],
  ] as const) {
    const collection = (model as unknown as mongoose.Model<unknown>).collection
    const count = await collection.countDocuments(missing("vendorName"))
    if (apply && count > 0 && vendors.length > 0) {
      await collection.bulkWrite(vendors.map((v) => ({ updateMany: { filter: { vendor: v._id, ...missing("vendorName") }, update: { $set: { vendorName: v.businessName } } } })))
    }
    const left = apply ? await collection.countDocuments(missing("vendorName")) : count
    console.info(`${name}: ${count} without a shop name${apply ? `, ${count - left} filled${left ? `, ${left} left because their shop was deleted` : ""}` : ""}`)
  }

  const bills = (Bill as unknown as mongoose.Model<unknown>).collection
  const billCount = await bills.countDocuments(missing("providerName"))
  if (apply && billCount > 0) {
    await bills.bulkWrite(BILL_PROVIDERS.map((p) => ({ updateMany: { filter: { provider: p.id, ...missing("providerName") }, update: { $set: { providerName: p.name } } } })))
  }
  console.info(`Bill: ${billCount} without a provider name${apply ? " → filled" : ""}`)

  if (!apply) console.info("Dry run. Re-run with --apply to write.")
  await mongoose.disconnect()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
