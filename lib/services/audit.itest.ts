/**
 * The admin audit log (DC-013) against a real (in-memory) MongoDB: entries are numbered and
 * chained, can't be changed through the app, and changes made behind its back (straight to
 * the collection) are caught by the chain check. Run with `npm run test:integration`.
 */
import { after, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import mongoose from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { gate, stallFirstQuery } from "./test-gates"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let audit: typeof import("./audit")
let core: typeof import("./core")
let server: MongoMemoryServer

const ADMIN = { id: new mongoose.Types.ObjectId().toString(), role: "admin" as const, firstName: "Ada", lastName: "Admin", email: "ada@demo.test", sessionId: "s-1" }
const entry = (id = "65f000000000000000000001") => ({ actor: ADMIN, action: "user.set_status" as const, target: { kind: "user" as const, id }, ip: "203.0.113.7" })
/** Behind the app's back, as someone with database access would. */
const raw = () => M.AuditEvent.collection

before(async () => {
  M = await import("../models")
  audit = await import("./audit")
  core = await import("./core")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("audit-tests"))
  await M.AuditEvent.syncIndexes()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

beforeEach(async () => {
  await raw().deleteMany({})
  await M.JobRun.deleteMany({})
  await M.AuditCheckpoint.deleteMany({})
})

describe("the audit chain", () => {
  it("numbers entries from 1 and links each to the one before", async () => {
    for (let i = 0; i < 3; i++) await audit.recordAudit({ ...entry(), outcome: "viewed" })
    const all = await M.AuditEvent.find().sort({ seq: 1 }).lean()
    assert.deepEqual(
      all.map((e) => e.seq),
      [1, 2, 3],
    )
    assert.equal(all[0].prevHash, "genesis")
    assert.equal(all[1].prevHash, all[0].hash)
    assert.equal(all[2].prevHash, all[1].hash)
    assert.deepEqual(await audit.verifyAuditChain(), { ok: true, entries: 3, head: all[2].hash })
  })

  it("an empty log checks out", async () => {
    assert.deepEqual(await audit.verifyAuditChain(), { ok: true, entries: 0, head: null })
  })

  it("a burst of appends on one server still makes one unbroken chain", async () => {
    await Promise.all(Array.from({ length: 50 }, () => audit.recordAudit({ ...entry(), outcome: "viewed" })))
    const seqs = (await M.AuditEvent.find().sort({ seq: 1 }).lean()).map((e) => e.seq)
    assert.deepEqual(
      seqs,
      Array.from({ length: 50 }, (_, i) => i + 1),
    )
    assert.equal((await audit.verifyAuditChain()).ok, true)
  })

  it("appends from several servers at once still make one chain", async () => {
    // Fresh copies of the module stand in for separate servers: they don't share a queue.
    const servers = await Promise.all(Array.from({ length: 4 }, (_, i) => import(`./audit?server=${i}`) as Promise<typeof import("./audit")>))
    assert.notEqual(servers[0].recordAudit, servers[1].recordAudit, "separate module copies")
    await Promise.all(servers.flatMap((s) => Array.from({ length: 3 }, () => s.recordAudit({ ...entry(), outcome: "viewed" }))))
    assert.equal(await M.AuditEvent.countDocuments(), 12)
    assert.equal((await audit.verifyAuditChain()).ok, true)
  })

  it("the app can't change or remove entries", async () => {
    await audit.recordAudit({ ...entry(), outcome: "viewed" })
    const refused = /append-only/
    await assert.rejects(M.AuditEvent.updateOne({ seq: 1 }, { $set: { reason: "x" } }), refused)
    await assert.rejects(M.AuditEvent.updateMany({}, { $set: { reason: "x" } }), refused)
    await assert.rejects(M.AuditEvent.findOneAndUpdate({ seq: 1 }, { $set: { reason: "x" } }), refused)
    await assert.rejects(M.AuditEvent.replaceOne({ seq: 1 }, {}), refused)
    await assert.rejects(M.AuditEvent.deleteOne({ seq: 1 }), refused)
    await assert.rejects(M.AuditEvent.deleteMany({}), refused)
    await assert.rejects(M.AuditEvent.findOneAndDelete({ seq: 1 }), refused)
    await assert.rejects(M.AuditEvent.bulkWrite([{ deleteOne: { filter: { seq: 1 } } }]), refused)
    const doc = (await M.AuditEvent.findOne({ seq: 1 }))!
    doc.reason = "rewritten"
    await assert.rejects(doc.save(), refused)
    await assert.rejects(doc.deleteOne(), refused)
    assert.equal(await M.AuditEvent.countDocuments(), 1)
    assert.equal((await M.AuditEvent.findOne({ seq: 1 }).lean())!.reason, undefined)
  })
})

describe("changes made straight to the database are caught", () => {
  beforeEach(async () => {
    for (let i = 0; i < 4; i++) await audit.recordAudit({ ...entry(), outcome: "viewed", reason: `entry ${i + 1}` })
  })

  it("an edited entry", async () => {
    await raw().updateOne({ seq: 2 }, { $set: { reason: "nothing to see" } })
    const check = await audit.verifyAuditChain()
    assert.equal(check.ok, false)
    assert.ok(!check.ok && check.brokenAt === 2 && /changed after it was written/.test(check.problem), JSON.stringify(check))
  })

  it("an edited actor, deep inside the entry", async () => {
    await raw().updateOne({ seq: 3 }, { $set: { "actor.email": "someone-else@demo.test" } })
    const check = await audit.verifyAuditChain()
    assert.ok(!check.ok && check.brokenAt === 3, JSON.stringify(check))
  })

  it("a removed entry", async () => {
    await raw().deleteOne({ seq: 2 })
    const check = await audit.verifyAuditChain()
    assert.ok(!check.ok && check.brokenAt === 3 && /missing/.test(check.problem), JSON.stringify(check))
  })

  it("a removed entry, renumbered to hide the gap", async () => {
    await raw().deleteOne({ seq: 2 })
    await raw().updateOne({ seq: 3 }, { $set: { seq: 2 } })
    await raw().updateOne({ seq: 4 }, { $set: { seq: 3 } })
    const check = await audit.verifyAuditChain()
    assert.ok(!check.ok && check.brokenAt === 2, JSON.stringify(check))
  })

  it("an entry with its hash recomputed without the key", async () => {
    const { createHash } = await import("node:crypto")
    await raw().updateOne({ seq: 4 }, { $set: { reason: "forged", hash: createHash("sha256").update("forged").digest("base64url") } })
    const check = await audit.verifyAuditChain()
    assert.ok(!check.ok && check.brokenAt === 4, JSON.stringify(check))
  })

  it("an entry copied in from another copy of the log made with the same key", async () => {
    const copied = (await raw().findOne({ seq: 2 }))!
    await raw().deleteMany({})
    for (let i = 0; i < 4; i++) await audit.recordAudit({ ...entry(), outcome: "viewed", reason: `other ${i + 1}` })
    await raw().deleteOne({ seq: 2 })
    await raw().insertOne(copied)
    const check = await audit.verifyAuditChain()
    assert.ok(!check.ok && check.brokenAt === 2 && /doesn't follow on/.test(check.problem), JSON.stringify(check))
  })

  it("every problem is listed, not just the first", async () => {
    await raw().updateOne({ seq: 1 }, { $set: { reason: "edited" } })
    await raw().deleteOne({ seq: 3 })
    const check = await audit.verifyAuditChain()
    assert.ok(!check.ok)
    assert.equal(check.brokenAt, 1)
    assert.deepEqual(
      check.problems.map((p) => [p.seq, p.problem]),
      [
        [1, "Entry 1 was changed after it was written"],
        [4, "Entries 3–3 are missing"],
      ],
    )
  })

  it("the newest entries deleted, given the count and head noted before", async () => {
    const noted = await audit.verifyAuditChain()
    const anchor = { entries: 4, head: noted.head!.slice(0, 16) }
    await raw().deleteMany({ seq: { $gt: 2 } })
    assert.equal((await audit.verifyAuditChain()).ok, true, "the chain alone can't tell")
    const check = await audit.verifyAuditChain(anchor)
    assert.ok(!check.ok && check.brokenAt === 3 && /newest entries are gone/.test(check.problem), JSON.stringify(check))
  })

  it("the newest entries deleted and new ones written in their place", async () => {
    const noted = await audit.verifyAuditChain()
    await raw().deleteMany({ seq: { $gt: 2 } })
    for (let i = 0; i < 3; i++) await audit.recordAudit({ ...entry(), outcome: "viewed", reason: "cover" })
    assert.equal((await audit.verifyAuditChain()).ok, true, "the chain alone can't tell")
    const check = await audit.verifyAuditChain({ entries: 4, head: noted.head! })
    assert.ok(!check.ok && check.brokenAt === 4 && /isn't the one recorded earlier/.test(check.problem), JSON.stringify(check))
  })

  it("the whole log deleted", async () => {
    const noted = await audit.verifyAuditChain()
    await raw().deleteMany({})
    const check = await audit.verifyAuditChain({ entries: 4, head: noted.head! })
    assert.ok(!check.ok && check.brokenAt === 1, JSON.stringify(check))
  })

  it("the daily job holds the log against its last intact check, and keeps failing", async () => {
    const run = async () => {
      const step = await audit.checkAuditChain().then(
        (result) => ({ name: "auditLog", outcome: "ok", result }),
        (error: Error) => ({ name: "auditLog", outcome: "failed", error: error.message }),
      )
      await M.JobRun.create({ job: "daily", status: step.outcome === "ok" ? "ok" : "failed", startedAt: new Date(), steps: [step] })
      return step.outcome
    }
    assert.equal(await run(), "ok")
    await audit.recordAudit({ ...entry(), outcome: "viewed" })
    assert.equal(await run(), "ok", "a longer log is fine")
    await raw().deleteOne({ seq: 5 })
    assert.equal(await run(), "failed")
    assert.equal(await run(), "failed", "a failed check doesn't become the new normal")
    await audit.recordAudit({ ...entry(), outcome: "viewed", reason: "cover" })
    assert.equal(await run(), "failed", "nor does writing over the gap")
  })

  it("the daily job's step fails, so support is alerted", async () => {
    await assert.doesNotReject(audit.checkAuditChain())
    await raw().updateOne({ seq: 1 }, { $set: { outcome: "succeeded" } })
    await assert.rejects(audit.checkAuditChain(), /Audit log broken at entry 1/)
  })
})

describe("the checkpoint the daily job holds the log against", () => {
  const add = async (count: number) => {
    for (let i = 0; i < count; i++) await audit.recordAudit({ ...entry(), outcome: "viewed" })
  }
  const deleteAfter = (seq: number) => raw().deleteMany({ seq: { $gt: seq } })
  const saved = () => M.AuditCheckpoint.findOne().lean()
  const headAt = async (seq: number) => (await raw().findOne({ seq }))!.hash as string
  /** A daily run from before the checkpoint existed, which found `entries` intact. */
  const recordRun = async (startedAt: string, entries: number) =>
    M.JobRun.create({ job: "daily", status: "ok", startedAt: new Date(startedAt), steps: [{ name: "auditLog", outcome: "ok", result: { entries, head: (await headAt(entries)).slice(0, 16) } }] })

  /** A run that reads the log at 4 entries, held just before it moves the checkpoint while another finds 5 and `meanwhile` happens. */
  const overlapped = async (meanwhile: () => Promise<unknown>) => {
    await add(3)
    await audit.checkAuditChain()
    await add(1)
    const [stalled, release] = [gate(), gate()]
    const undo = stallFirstQuery(M.AuditCheckpoint, "updateOne", stalled.open, release.passed)
    try {
      const slow = audit.checkAuditChain()
      await Promise.race([stalled.passed, slow]) // if it never moves the checkpoint, fail below rather than hang
      await add(1)
      assert.equal((await audit.checkAuditChain()).entries, 5)
      const five = [5, await headAt(5)]
      await meanwhile()
      release.open()
      const outcome = await slow.then(
        (result) => result.entries,
        (error: Error) => error.message,
      )
      const checkpoint = await saved()
      assert.deepEqual([checkpoint?.entries, checkpoint?.head], five, "the checkpoint stays where the furthest run put it")
      return outcome
    } finally {
      release.open()
      undo()
    }
  }

  it("overlapping runs: one that saw fewer entries but finishes last doesn't move it back", async () => {
    assert.equal(await overlapped(async () => {}), 5, "the slow run checks again, against the newer checkpoint")
    await deleteAfter(4)
    await assert.rejects(audit.checkAuditChain(), /newest entries are gone: the log had 5, now it ends at 4/)
  })

  it("overlapping runs: entries deleted after the other run saw them fail the slow run too", async () => {
    assert.match(String(await overlapped(() => deleteAfter(4))), /the log had 5, now it ends at 4/)
  })

  it("overlapping runs: a stale run can't move it past entries that were written over", async () => {
    await add(3)
    await audit.checkAuditChain()
    await add(2)
    // The first run has read the checkpoint at 3. Before it reads the log, another run moves
    // the checkpoint to 5, then entry 5 is replaced and a sixth added.
    const find = M.AuditEvent.find
    let slowScan = true
    M.AuditEvent.find = function (this: unknown, ...args: unknown[]) {
      const query = (find as (...a: unknown[]) => ReturnType<typeof find>).apply(M.AuditEvent, args)
      if (!slowScan) return query
      slowScan = false
      const cursor = async function* () {
        await audit.checkAuditChain()
        await deleteAfter(4)
        await add(2)
        yield* query.sort({ seq: 1 }).lean().cursor()
      }
      return { sort: () => ({ lean: () => ({ cursor }) }) }
    } as unknown as typeof find
    try {
      await assert.rejects(audit.checkAuditChain(), /Entry 5 isn't the one recorded earlier/)
    } finally {
      M.AuditEvent.find = find
    }
    assert.equal((await saved())?.entries, 5)
  })

  it("first use by two runs at once: both pass and one checkpoint is kept", async () => {
    await add(4)
    await recordRun("2026-12-20T10:00:00Z", 3)
    await Promise.all([audit.checkAuditChain(), audit.checkAuditChain()])
    assert.deepEqual((await M.AuditCheckpoint.find().lean()).map((c) => c.entries), [4])
  })

  it("first use: carries over the run that saw the most entries, not the one that started last", async () => {
    await add(5)
    await recordRun("2026-12-20T10:00:00Z", 5)
    await recordRun("2026-12-20T10:01:00Z", 4)
    await deleteAfter(4)
    await assert.rejects(audit.checkAuditChain(), /the log had 5, now it ends at 4/)
  })

  it("first use: a carried-over baseline that no longer holds outlives the runs it came from", async () => {
    await add(4)
    await recordRun("2026-12-20T10:00:00Z", 4)
    await deleteAfter(2)
    await assert.rejects(audit.checkAuditChain(), /the log had 4, now it ends at 2/)
    await M.JobRun.deleteMany({})
    await assert.rejects(audit.checkAuditChain(), /the log had 4, now it ends at 2/)
  })

  it("expired job runs: a shortened log is still caught", async () => {
    await add(4)
    await recordRun("2026-12-20T10:00:00Z", 4)
    await audit.checkAuditChain()
    await M.JobRun.deleteMany({}) // as the 90-day TTL index does
    await deleteAfter(2)
    await assert.rejects(audit.checkAuditChain(), /the log had 4, now it ends at 2/)
    await add(3)
    await assert.rejects(audit.checkAuditChain(), /Entry 4 isn't the one recorded earlier/, "nor can it be written over")
  })

  it("a failed check never moves it, even when the log is longer", async () => {
    await add(4)
    await audit.checkAuditChain()
    const before = await saved()
    await add(2)
    await raw().updateOne({ seq: 5 }, { $set: { reason: "edited" } })
    await assert.rejects(audit.checkAuditChain(), /broken at entry 5/)
    assert.deepEqual(await saved(), before)
    await deleteAfter(3)
    await assert.rejects(audit.checkAuditChain(), /broken at entry 4/)
    assert.deepEqual(await saved(), before)
  })

  it("an empty log has nothing to record, and passes until there has been one", async () => {
    assert.deepEqual(await audit.checkAuditChain(), { entries: 0, head: null })
    assert.equal(await saved(), null)
    await add(1)
    await audit.checkAuditChain()
    await deleteAfter(0)
    await assert.rejects(audit.checkAuditChain(), /the log had 1, now it ends at 0/)
  })
})

describe("npm run audit:verify, as the runbook gives it", () => {
  const verify = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      // One command line, since npm is a .cmd file on Windows and needs the shell. Only values made here go in.
      const command = ["npm run -s audit:verify --", ...args].join(" ")
      execFile(command, { shell: true, env: { ...process.env, MONGODB_URI: server.getUri("audit-tests") } }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr }))
    })

  it("says intact or broken, fails when broken, and refuses half the numbers", async () => {
    for (let i = 0; i < 4; i++) await audit.recordAudit({ ...entry(), outcome: "viewed" })
    const head = (await audit.verifyAuditChain()).head!.slice(0, 16)
    const [intact, half] = await Promise.all([verify("--entries", "4", "--head", head), verify("--entries", "4")])
    assert.ok(intact.code === 0 && /INTACT, and it still holds the 4 entries/.test(intact.out), intact.out)
    assert.ok(half.code === 1 && /Give both/.test(half.out), half.out)

    await raw().deleteOne({ seq: 4 })
    const broken = await verify("--entries", "4", "--head", head)
    assert.ok(broken.code === 1 && /BROKEN: 1 problem.*\n.*newest entries are gone/.test(broken.out), broken.out)
  })
})

describe("keys", () => {
  it("entries made before AUDIT_KEY was set still check out after", async () => {
    await audit.recordAudit({ ...entry(), outcome: "viewed" })
    process.env.AUDIT_KEY = "audit-key-for-tests-audit-key-for-tests"
    try {
      await audit.recordAudit({ ...entry(), outcome: "viewed" })
      const keys = (await M.AuditEvent.find().sort({ seq: 1 }).lean()).map((e) => e.keyId)
      assert.deepEqual(keys, ["s", "a"])
      assert.equal((await audit.verifyAuditChain()).ok, true)
    } finally {
      delete process.env.AUDIT_KEY
    }
    // Without AUDIT_KEY its entries can't be checked, which is reported, not passed.
    const check = await audit.verifyAuditChain()
    assert.ok(!check.ok && check.brokenAt === 2 && /AUDIT_KEY is needed/.test(check.problem), JSON.stringify(check))
  })
})

describe("text the database can't store as given", () => {
  it("a reason cut in the middle of an emoji isn't reported as tampering", async () => {
    await audit.recordAudit({ ...entry(), outcome: "viewed", reason: "x".repeat(299) + "😀", details: { note: "half \ud83d", nested: { gone: undefined, at: new Date() } } })
    assert.deepEqual((await audit.verifyAuditChain()).ok, true)
  })
})

describe("audited admin changes", () => {
  it("a change whose outcome was never written is listed", async () => {
    await audit.audited(entry(), async () => 1)
    await audit.recordAudit({ ...entry(), outcome: "requested" })
    await audit.recordAudit({ ...entry(), outcome: "viewed" })
    assert.deepEqual(await audit.changesWithoutOutcome(), [3])
  })

  it("records the request, then the outcome pointing back at it", async () => {
    const result = await audit.audited({ ...entry(), reason: "  fraud report " }, async () => 3, (n) => ({ sessionsEnded: n }))
    assert.equal(result, 3)
    const [requested, succeeded] = await M.AuditEvent.find().sort({ seq: 1 }).lean()
    assert.equal(requested.outcome, "requested")
    assert.equal(requested.reason, "  fraud report ")
    assert.equal(requested.actor.email, "ada@demo.test")
    assert.equal(requested.actor.ip, "203.0.113.7")
    assert.equal(succeeded.outcome, "succeeded")
    assert.equal(succeeded.of, 1)
    assert.deepEqual(succeeded.details, { sessionsEnded: 3 })
  })

  it("a refusal for want of a fresh code is recorded as denied", async () => {
    await assert.rejects(
      audit.audited(entry(), async () => {
        throw new core.StepUpRequired()
      }),
      core.StepUpRequired,
    )
    const outcomes = (await M.AuditEvent.find().sort({ seq: 1 }).lean()).map((e) => [e.outcome, e.details])
    assert.deepEqual(outcomes, [
      ["requested", undefined],
      ["denied", { reason: "step_up_required" }],
    ])
  })

  it("a failure is recorded with what the admin was told, not internals", async () => {
    await assert.rejects(
      audit.audited(entry(), async () => {
        throw new core.AppError("That order can't be cancelled now.")
      }),
    )
    await assert.rejects(
      audit.audited(entry(), async () => {
        throw new Error("connection string mongodb://user:secret@host")
      }),
    )
    const failed = await M.AuditEvent.find({ outcome: "failed" }).sort({ seq: 1 }).lean()
    assert.deepEqual(
      failed.map((e) => e.details),
      [{ error: "That order can't be cancelled now." }, { error: "Unexpected error" }],
    )
  })

  it("nothing happens if the request can't be recorded", async () => {
    let ran = false
    await assert.rejects(
      audit.audited({ ...entry(), actor: { ...ADMIN, id: "not-an-id" } }, async () => {
        ran = true
      }),
    )
    assert.equal(ran, false)
    assert.equal(await M.AuditEvent.countDocuments(), 0)
  })

  it("a view that can't be recorded doesn't break the page", async () => {
    await assert.doesNotReject(audit.recordView({ ...entry(), actor: { ...ADMIN, id: "not-an-id" } }))
  })

  it("long input is clipped, and the page filters by admin and record", async () => {
    await audit.recordAudit({ ...entry("x".repeat(500)), outcome: "viewed", reason: "r".repeat(1000) })
    await audit.recordAudit({ ...entry("65f000000000000000000002"), outcome: "viewed" })
    const [clipped] = await M.AuditEvent.find({ seq: 1 }).lean()
    assert.equal(clipped.target.id!.length, 200)
    assert.equal(clipped.reason!.length, 300)
    assert.equal((await audit.findAuditEvents({ targetId: "65f000000000000000000002" })).length, 1)
    assert.equal((await audit.findAuditEvents({ actorId: ADMIN.id })).length, 2)
    assert.equal((await audit.findAuditEvents({ actorId: new mongoose.Types.ObjectId().toString() })).length, 0)
    assert.deepEqual(
      (await audit.findAuditEvents({ before: 2 })).map((e) => e.seq),
      [1],
    )
    assert.equal((await audit.verifyAuditChain()).ok, true)
  })
})
