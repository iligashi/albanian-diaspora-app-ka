/**
 * A backup restores to an identical database, against a real (in-memory) MongoDB: every
 * document with its exact types, GridFS photo files and indexes. Restore refuses damaged
 * backups and occupied databases. Run with `npm run test:integration`.
 */
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { backupDatabase, restoreDatabase } from "./backup"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

const { EJSON } = mongoose.mongo.BSON
let server: MongoMemoryServer
let work: string
let source: mongoose.mongo.Db
let backupDir: string

/** Every collection's documents as canonical Extended JSON, so types (dates, ids, binaries) are compared too. */
async function contents(db: mongoose.mongo.Db) {
  const names = (await db.listCollections().toArray()).map((c) => c.name).sort()
  const out: Record<string, string[]> = {}
  for (const name of names) out[name] = (await db.collection(name).find({}, { sort: { _id: 1 } }).toArray()).map((d) => EJSON.stringify(d, { relaxed: false }))
  return out
}
const indexNames = async (db: mongoose.mongo.Db, name: string) => (await db.collection(name).indexes()).map((i) => i.name).sort()

before(async () => {
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("backup-source"))
  await (await import("../seed")).seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  source = mongoose.connection.db!
  // A stored photo, as the app keeps them, and a document with awkward types.
  const bucket = new mongoose.mongo.GridFSBucket(source, { bucketName: "media" })
  await new Promise<void>((resolve, reject) => bucket.openUploadStream("photo.jpg").on("finish", () => resolve()).on("error", reject).end(Buffer.alloc(300_000, 7)))
  await source.collection("odd").insertOne({ when: new Date(0), big: mongoose.mongo.Long.fromString("9007199254740993"), bytes: new mongoose.mongo.Binary(Buffer.from([0, 1, 2])), price: mongoose.mongo.Decimal128.fromString("1.10"), text: "line\nbreak ☃" })
  work = await mkdtemp(join(tmpdir(), "dc-backup-"))
  backupDir = join(work, "backup")
  await backupDatabase(source, backupDir)
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
  await rm(work, { recursive: true, force: true })
})

describe("backup and restore", () => {
  it("restores an identical database, photo files and indexes included", async () => {
    const target = mongoose.connection.getClient().db("backup-restored")
    const { restored } = await restoreDatabase(target, backupDir)
    assert.deepEqual(await contents(target), await contents(source))
    assert.ok(restored.some((c) => c.name === "media.chunks" && c.count > 1), "GridFS chunks are in the backup")
    for (const name of ["users", "bookings", "outboxevents", "jobruns"]) {
      if (!(await source.listCollections({ name }).hasNext())) continue
      assert.deepEqual(await indexNames(target, name), await indexNames(source, name), `${name} indexes`)
    }
    const unique = (await target.collection("users").indexes()).find((i) => i.key.email === 1)
    assert.equal(unique?.unique, true, "index options survive")
  })

  it("refuses a database that already has data, and replaces it only when told", async () => {
    const target = mongoose.connection.getClient().db("backup-occupied")
    await target.collection("users").insertOne({ email: "someone@else.test" })
    await target.collection("keep-me").insertOne({ x: 1 })
    await assert.rejects(restoreDatabase(target, backupDir), /already has data in users/)
    assert.equal(await target.collection("users").countDocuments(), 1, "nothing was written")
    await restoreDatabase(target, backupDir, { replace: true })
    assert.equal(await target.collection("users").countDocuments({ email: "someone@else.test" }), 0)
    assert.equal(await target.collection("users").countDocuments(), await source.collection("users").countDocuments())
    assert.equal(await target.collection("keep-me").countDocuments(), 1, "collections outside the backup are left alone")
  })

  it("refuses a damaged backup before writing anything", async () => {
    const damaged = join(work, "damaged")
    await backupDatabase(source, damaged)
    const file = (await readdir(damaged)).find((f) => f.startsWith("users"))!
    await writeFile(join(damaged, file), "not the backup")
    const target = mongoose.connection.getClient().db("backup-damaged")
    await assert.rejects(restoreDatabase(target, damaged), /users\.jsonl\.gz doesn't match the manifest/)
    assert.equal((await target.listCollections().toArray()).length, 0)
  })

  it("won't write a backup over another", async () => {
    await assert.rejects(backupDatabase(source, backupDir), /already holds a backup/)
  })
})
