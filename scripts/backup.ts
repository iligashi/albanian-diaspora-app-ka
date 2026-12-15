/**
 * Writes a logical backup of the database (lib/ops/backup.ts) to backups/<database>-<time>/.
 * The backup holds personal data: keep it encrypted and off this machine's shared folders,
 * never commit it or upload it as a CI artifact. See docs/operations/backups-and-recovery.md.
 *
 * Usage: npm run db:backup                 (the database in MONGODB_URI, from .env.local / .env)
 *        npm run db:backup -- --out <dir>
 */
import { join } from "node:path"
import mongoose from "mongoose"
import { backupDatabase } from "../lib/ops/backup"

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
  await mongoose.connect(uri)
  const db = mongoose.connection.db!
  const outAt = process.argv.indexOf("--out")
  const dir = outAt > 0 ? process.argv[outAt + 1] : join("backups", `${db.databaseName}-${new Date().toISOString().replace(/[:.]/g, "-")}`)
  const manifest = await backupDatabase(db, dir)
  for (const c of manifest.collections) console.info(`${c.name}: ${c.count}`)
  console.info(`Backed up ${manifest.collections.length} collections of ${manifest.database} to ${dir}`)
  await mongoose.disconnect()
}

main().catch(async (error) => {
  console.error(error)
  await mongoose.disconnect().catch(() => undefined)
  process.exit(1)
})
