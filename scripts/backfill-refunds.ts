/**
 * One-off, idempotent (task 25): gives a refund status to orders that ended with a
 * refund before refunds were tracked. Refunded already: `refund_completed`. Still owed:
 * `refund_failed`, for support to check and retry in /admin/refunds. Moves no money.
 * The rules are in lib/services/refund-backfill.ts.
 *
 * Run it after deploying task 25. Until then, an old order whose refund never went
 * through shows as "Refund not completed" in the gift queue but can't be retried.
 *
 * Usage: npm run backfill:refunds            (reports what it would change)
 *        npm run backfill:refunds -- --apply (changes it)
 *
 * Reads .env.local / .env automatically. Safe to run more than once.
 */
import mongoose from "mongoose"
import { backfillRefunds } from "../lib/services/refund-backfill"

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
  for (const r of await backfillRefunds({ apply })) {
    console.info(`${r.model}: ${r.completed.length} refunded already, ${r.owed.length} still owed, ${r.neverCharged.length} never charged${apply ? " → done" : ""}`)
    if (r.owed.length) console.info(`  Still owed, for support: ${r.owed.join(", ")}`)
    if (r.neverCharged.length) console.warn(`  Never charged, left alone: ${r.neverCharged.join(", ")}`)
  }
  if (!apply) console.info("Dry run. Re-run with --apply to write.")
  await mongoose.disconnect()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
