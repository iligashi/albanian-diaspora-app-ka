/**
 * Restores a backup made by `npm run db:backup` (lib/ops/backup.ts). The target is never read
 * from MONGODB_URI, so a restore can't land on production by accident: name it with --to.
 * Without --apply it only checks the backup and says what it would do.
 *
 * Usage: npm run db:restore -- <backup dir> --to <mongodb uri>             (checks only)
 *        npm run db:restore -- <backup dir> --to <mongodb uri> --apply     (into an empty database)
 *        npm run db:restore -- <backup dir> --to <mongodb uri> --apply --replace
 *          (drops the collections in the backup first: for recovering production after an incident)
 */
import mongoose from "mongoose"
import { restoreDatabase, verifyBackup } from "../lib/ops/backup"

const flag = (name: string) => process.argv.includes(name)
const valueOf = (name: string) => {
  const at = process.argv.indexOf(name)
  return at > 0 ? process.argv[at + 1] : undefined
}

async function main() {
  const dir = process.argv[2]
  const target = valueOf("--to")
  if (!dir || dir.startsWith("--") || !target) throw new Error("Usage: npm run db:restore -- <backup dir> --to <mongodb uri> [--apply] [--replace]")
  const manifest = await verifyBackup(dir)
  const total = manifest.collections.reduce((sum, c) => sum + c.count, 0)
  console.info(`Backup of ${manifest.database} from ${manifest.createdAt}: ${manifest.collections.length} collections, ${total} documents, every file checks out.`)

  await mongoose.connect(target)
  const db = mongoose.connection.db!
  const host = mongoose.connection.host
  if (!flag("--apply")) {
    console.info(`Would restore into database "${db.databaseName}" on ${host}${flag("--replace") ? ", dropping the collections in the backup first" : ""}.`)
    console.info("Dry run. Re-run with --apply to write.")
  } else {
    const { restored } = await restoreDatabase(db, dir, { replace: flag("--replace") })
    for (const c of restored) console.info(`${c.name}: ${c.count}`)
    console.info(`Restored into "${db.databaseName}" on ${host}.`)
  }
  await mongoose.disconnect()
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error)
  await mongoose.disconnect().catch(() => undefined)
  process.exit(1)
})
