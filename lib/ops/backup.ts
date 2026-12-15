/**
 * Logical backup and restore of the app's database (DC-012), for clusters without managed
 * backups (the free Atlas tier has none). Every collection, GridFS photo files included, is
 * written as canonical Extended JSON, one document per line, gzipped, with its indexes and a
 * SHA-256 per file in manifest.json. Restore checks every file against the manifest before it
 * writes anything, and never writes over data unless told to.
 *
 * Not a point-in-time copy: collections are read one after another, so writes during a backup
 * can land in some files and not others. Take it when traffic is low; managed backups with
 * point-in-time recovery (Atlas M10+) don't have this limit. See docs/operations/backups-and-recovery.md.
 */
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { pipeline } from "node:stream/promises"
import { createGunzip, createGzip } from "node:zlib"
import mongoose from "mongoose"

const { EJSON } = mongoose.mongo.BSON
type Db = mongoose.mongo.Db
type IndexSpec = { name: string; key: Record<string, unknown>; [option: string]: unknown }

export const BACKUP_FORMAT = 1
const BATCH = 1000

export type Manifest = {
  format: number
  database: string
  createdAt: string
  collections: Array<{ name: string; file: string; count: number; sha256: string; indexes: IndexSpec[] }>
}

const sha256Of = async (path: string) => {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest("hex")
}

/** Collections worth backing up: everything but MongoDB's own and views. */
async function collectionNames(db: Db) {
  const all = await db.listCollections({}, { nameOnly: false }).toArray()
  return all
    .filter((c) => c.type === "collection" && !c.name.startsWith("system."))
    .map((c) => c.name)
    .sort()
}

/** Writes a backup of `db` into `dir` (created, must not hold a backup already). */
export async function backupDatabase(db: Db, dir: string, now = new Date()): Promise<Manifest> {
  await mkdir(dir, { recursive: true })
  const existing = await readFile(join(dir, "manifest.json")).catch(() => null)
  if (existing) throw new Error(`${dir} already holds a backup.`)

  const manifest: Manifest = { format: BACKUP_FORMAT, database: db.databaseName, createdAt: now.toISOString(), collections: [] }
  for (const name of await collectionNames(db)) {
    const collection = db.collection(name)
    const file = `${encodeURIComponent(name)}.jsonl.gz`
    let count = 0
    const cursor = collection.find({}, { sort: { _id: 1 } })
    async function* lines() {
      for await (const doc of cursor) {
        count++
        yield `${EJSON.stringify(doc, { relaxed: false })}\n`
      }
    }
    await pipeline(lines, createGzip(), createWriteStream(join(dir, file), { flags: "wx" }))
    const indexes = (await collection.indexes()).map(({ v: _v, ns: _ns, ...spec }) => spec as IndexSpec)
    manifest.collections.push({ name, file, count, sha256: await sha256Of(join(dir, file)), indexes })
  }
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" })
  return manifest
}

/** Reads a backup's manifest and checks every file is complete and unchanged. */
export async function verifyBackup(dir: string): Promise<Manifest> {
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as Manifest
  if (manifest.format !== BACKUP_FORMAT) throw new Error(`Unknown backup format ${manifest.format}.`)
  for (const c of manifest.collections) {
    if (c.file.includes("/") || c.file.includes("\\") || c.file.startsWith(".")) throw new Error(`Unsafe file name in manifest: ${c.file}`)
    const actual = await sha256Of(join(dir, c.file)).catch(() => "missing")
    if (actual !== c.sha256) throw new Error(`${c.file} doesn't match the manifest (${actual === "missing" ? "missing" : "changed or damaged"}). Nothing was restored.`)
  }
  return manifest
}

/**
 * Restores a backup into `db`. Refuses when any collection it would restore already holds
 * documents, unless `replace` is set, in which case those collections are dropped first.
 * Collections not in the backup are left alone.
 */
export async function restoreDatabase(db: Db, dir: string, { replace = false } = {}) {
  const manifest = await verifyBackup(dir)
  const present = new Set(await collectionNames(db))
  const occupied: string[] = []
  for (const c of manifest.collections) {
    if (present.has(c.name) && (await db.collection(c.name).estimatedDocumentCount()) > 0) occupied.push(c.name)
  }
  if (occupied.length && !replace) {
    throw new Error(`${db.databaseName} already has data in ${occupied.join(", ")}. Restore into an empty database, or pass replace to drop them first.`)
  }

  const restored: Array<{ name: string; count: number }> = []
  for (const c of manifest.collections) {
    if (present.has(c.name)) await db.collection(c.name).drop()
    const collection = db.collection(c.name)
    let batch: mongoose.mongo.Document[] = []
    let count = 0
    const lines = createInterface({ input: createReadStream(join(dir, c.file)).pipe(createGunzip()), crlfDelay: Infinity })
    for await (const line of lines) {
      if (!line) continue
      batch.push(EJSON.parse(line, { relaxed: false }) as mongoose.mongo.Document)
      if (batch.length === BATCH) {
        await collection.insertMany(batch, { ordered: true })
        count += batch.length
        batch = []
      }
    }
    if (batch.length) {
      await collection.insertMany(batch, { ordered: true })
      count += batch.length
    }
    if (count === 0) await db.createCollection(c.name).catch(() => undefined)
    const indexes = c.indexes.filter((i) => i.name !== "_id_")
    if (indexes.length) await collection.createIndexes(indexes as mongoose.mongo.IndexDescription[])
    if (count !== c.count) throw new Error(`${c.name}: restored ${count} documents, the backup lists ${c.count}.`)
    restored.push({ name: c.name, count })
  }
  return { manifest, restored }
}
