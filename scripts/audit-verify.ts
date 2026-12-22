/**
 * Checks the admin audit log by hand, without the app: numbering, links and hashes, and,
 * given a count and head noted earlier outside the database, that the log still holds those
 * entries. Only reads. Exits 1 if anything is wrong. When to run it, where the keys and
 * numbers come from and what to do next: docs/operations/audit-log-verification.md.
 *
 * Usage: npm run audit:verify                                  (the log in MONGODB_URI)
 *        npm run audit:verify -- --entries <n> --head <head>   (and against numbers noted earlier)
 *
 * Reads .env.local / .env; variables already set win. Needs the AUDIT_KEY and SESSION_SECRET
 * the entries were written with.
 */
import mongoose from "mongoose"
import { changesWithoutOutcome, verifyAuditChain, type ChainAnchor } from "../lib/services/audit"

for (const file of [".env.local", ".env"]) {
  try {
    process.loadEnvFile(file)
  } catch {
    // file is optional
  }
}

const valueOf = (name: string) => {
  const at = process.argv.indexOf(name)
  return at > 0 ? process.argv[at + 1] : undefined
}

/** The count and head to check against, if given. A half-given or mistyped pair is refused, not skipped. */
function anchorFromArgs(): ChainAnchor | undefined {
  if (!process.argv.includes("--entries") && !process.argv.includes("--head")) return undefined
  const entries = Number(valueOf("--entries"))
  const head = valueOf("--head") ?? ""
  if (!Number.isInteger(entries) || entries < 1 || !/^[\w-]{16,43}$/.test(head)) throw new Error("Give both: --entries <a whole number> --head <at least 16 characters>.")
  return { entries, head }
}

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri || uri === "memory") throw new Error("Set MONGODB_URI to a real database.")
  const anchor = anchorFromArgs()
  // Mongoose would otherwise create missing collections and indexes: this must change nothing.
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false })
  console.info(`Checking the audit log in "${mongoose.connection.name}" on ${mongoose.connection.host}.`)

  const check = await verifyAuditChain(anchor)
  console.info(`Entries: ${check.entries}\nHead: ${check.head ?? "none"}`)
  if (check.ok) {
    console.info(anchor ? `INTACT, and it still holds the ${anchor.entries} entries noted earlier.` : "INTACT. Without --entries and --head, deleted newest entries wouldn't show.")
  } else {
    console.error(`BROKEN: ${check.found} problem(s).`)
    for (const p of check.problems) console.error(`  #${p.seq}: ${p.problem}`)
    if (check.found > check.problems.length) console.error(`  …and ${check.found - check.problems.length} more.`)
    process.exitCode = 1
  }

  const unfinished = await changesWithoutOutcome()
  if (unfinished.length) console.warn(`Changes with no outcome recorded (look at what became of each): ${unfinished.map((seq) => `#${seq}`).join(", ")}`)
  await mongoose.disconnect()
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error)
  await mongoose.disconnect().catch(() => undefined)
  process.exit(1)
})
