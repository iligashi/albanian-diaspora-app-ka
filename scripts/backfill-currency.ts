/**
 * One-off, idempotent: sets `currency: "EUR"` on money records written before the
 * currency was stored (roadmap task 12). Every amount before then was in euros.
 *
 * Usage: npm run backfill:currency            (reports what it would change)
 *        npm run backfill:currency -- --apply (changes it)
 *
 * Reads .env.local / .env automatically. Safe to run more than once.
 */
import mongoose from "mongoose"
import { DEFAULT_CURRENCY } from "../lib/domain/money"
import { Bill, Booking, GiftOrder, Offering, Plan, Product, Transaction, Wallet, WalletEntry } from "../lib/models"

for (const file of [".env.local", ".env"]) {
  try {
    process.loadEnvFile(file)
  } catch {
    // file is optional
  }
}

const MODELS = { Product, Offering, Bill, GiftOrder, Booking, Transaction, Wallet, WalletEntry, Plan }

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri || uri === "memory") throw new Error("Set MONGODB_URI to a real database.")
  const apply = process.argv.includes("--apply")
  await mongoose.connect(uri)
  const missing = { currency: { $exists: false } }
  for (const [name, model] of Object.entries(MODELS)) {
    const collection = (model as unknown as mongoose.Model<unknown>).collection
    const count = await collection.countDocuments(missing)
    if (apply && count > 0) await collection.updateMany(missing, { $set: { currency: DEFAULT_CURRENCY } })
    console.info(`${name}: ${count} record(s) without a currency${apply && count > 0 ? ` → set to ${DEFAULT_CURRENCY}` : ""}`)
  }
  if (!apply) console.info("Dry run. Re-run with --apply to write.")
  await mongoose.disconnect()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
