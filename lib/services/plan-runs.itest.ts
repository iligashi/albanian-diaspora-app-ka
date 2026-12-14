/**
 * Recurring plans that stop part way (review finding DC-003): every occurrence is
 * recorded as a PlanRun before the plan moves on, so a run that stops is finished by a
 * later one, never skipped and never placed twice. Run with `npm run test:integration`.
 */
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let plans: typeof import("./plans")
let wallet: typeof import("./wallet")
let server: MongoMemoryServer
let arben: string
let mom: string
const restore: (() => void)[] = []

before(async () => {
  M = await import("../models")
  plans = await import("./plans")
  wallet = await import("./wallet")
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("plan-run-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = a._id.toString()
  mom = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

afterEach(() => {
  for (const r of restore.splice(0)) r()
})

const later = (minutes: number) => new Date(Date.now() + minutes * 60_000)

/** A monthly bill plan whose next occurrence is due now. */
async function duePlan(title: string, payWith = "card") {
  const plan = await plans.createPlan(arben, {
    kind: "bill",
    title,
    recipientId: mom,
    interval: "monthly",
    payWith,
    firstOccurrence: new Date(),
    bill: { provider: "kru-prishtina", accountNumber: "W-77", amountCents: 1890 },
  })
  await M.Plan.updateOne({ _id: plan._id }, { $set: { nextRunAt: new Date(Date.now() - 1000) } })
  return plan._id
}
const makeDue = (id: Types.ObjectId) => M.Plan.updateOne({ _id: id }, { $set: { nextRunAt: new Date(Date.now() - 1000) } })
const billsOf = (plan: Types.ObjectId) => M.Bill.find({ plan }).lean()
const runsOf = (plan: Types.ObjectId) => M.PlanRun.find({ plan }).sort({ occurrence: 1 }).lean()
const notices = (run: { _id: Types.ObjectId }) => M.Notification.countDocuments({ dedupeKey: `plan_run_${run._id}` })

/** Makes the given call of PlanRun.findOneAndUpdate (1: taking the lease, 2: recording the outcome) fail, as a stopped process would. */
function stopAtRunUpdate(nth: number) {
  const original = M.PlanRun.findOneAndUpdate.bind(M.PlanRun)
  let calls = 0
  M.PlanRun.findOneAndUpdate = ((...args: unknown[]) => {
    if (++calls === nth) throw new Error("process stopped")
    return (original as (...a: unknown[]) => unknown)(...args)
  }) as unknown as typeof M.PlanRun.findOneAndUpdate
  const undo = () => (M.PlanRun.findOneAndUpdate = original)
  restore.push(undo)
  return undo
}

describe("an occurrence is never skipped", () => {
  it("a run that stopped before placing its order is finished by the next one, for the same occurrence", async () => {
    const id = await duePlan("Water, stopped before placing")
    const due = (await M.Plan.findById(id).lean())!
    const undo = stopAtRunUpdate(1)
    const first = await plans.runDuePlans()
    undo()
    assert.equal(first.ran, 0)
    assert.equal((await billsOf(id)).length, 0)
    const moved = (await M.Plan.findById(id).lean())!
    assert.ok(moved.nextRunAt > new Date(), "the plan moved on to next month")
    const [run] = await runsOf(id)
    assert.equal(run.status, "claimed")
    assert.equal(run.occurrence.getTime(), due.nextOccurrence.getTime(), "but this occurrence is recorded")

    // Two runners at once: the occurrence is placed once.
    const [a, b] = await Promise.all([plans.runDuePlans(), plans.runDuePlans()])
    assert.equal(a.resumed + b.resumed, 1)
    const bills = await billsOf(id)
    assert.equal(bills.length, 1)
    assert.equal(bills[0].idempotencyKey, `plan_run_${run._id}`)
    const done = (await runsOf(id))[0]
    assert.equal(done.status, "done")
    assert.equal(done.outcome, "placed")
    assert.equal(done.reference, bills[0].reference)
    assert.equal(await notices(run), 1)
    assert.equal((await M.Plan.findById(id).lean())!.runs, 1)
  })

  it("a run that stopped after placing its order, before recording it, finds that order: no second order or charge", async () => {
    const id = await duePlan("Water, stopped after placing")
    const undo = stopAtRunUpdate(2)
    await plans.runDuePlans()
    undo()
    const [bill] = await billsOf(id)
    assert.ok(bill, "the order was placed (and charged)")
    const [run] = await runsOf(id)
    assert.equal(run.status, "claimed")

    // Its lease is still held: nobody takes it over yet.
    assert.equal((await plans.runDuePlans()).resumed, 0)
    const resumed = await plans.runDuePlans(later(plans.PLAN_RUN_LEASE_MS / 60_000 + 1))
    assert.equal(resumed.resumed, 1)
    assert.equal(resumed.succeeded, 1)
    assert.equal((await billsOf(id)).length, 1, "no second order")
    assert.equal(await M.PaymentAttempt.countDocuments({ subjectId: bill._id, type: "charge" }), 1, "no second charge")
    const done = (await runsOf(id))[0]
    assert.equal(done.outcome, "placed")
    assert.equal(done.reference, bill.reference)
    assert.equal(done.attempts, 2)
    assert.equal(await notices(run), 1)
  })

  it("a run whose plan was cancelled before its order was placed is skipped, not placed", async () => {
    const id = await duePlan("Water, cancelled meanwhile")
    const undo = stopAtRunUpdate(1)
    await plans.runDuePlans()
    undo()
    await plans.setPlanStatus(arben, id.toString(), "cancelled")
    const result = await plans.runDuePlans()
    assert.equal(result.skipped, 1)
    assert.equal((await billsOf(id)).length, 0)
    const [run] = await runsOf(id)
    assert.equal(run.status, "done")
    assert.equal(run.outcome, "skipped")
    assert.equal(await notices(run), 0)
  })
})

describe("the plan and the customer hear of each run once", () => {
  it("a failure whose notice didn't go out is finished later, counted once, and the plan pauses after exactly three", async () => {
    const empty = await wallet.createFamilyWallet(arben, "Empty for plans")
    const id = await duePlan("Internet, empty wallet", empty._id.toString())
    const create = M.Notification.create.bind(M.Notification)
    M.Notification.create = (async () => {
      throw new Error("notifications unavailable")
    }) as unknown as typeof M.Notification.create
    restore.push(() => (M.Notification.create = create))
    await plans.runDuePlans()
    restore.pop()!()

    const [run] = await runsOf(id)
    assert.equal(run.status, "recorded")
    assert.equal(run.outcome, "failed")
    assert.equal((await M.Plan.findById(id).lean())!.consecutiveFailures, 1)

    const at = later(plans.PLAN_RUN_LEASE_MS / 60_000 + 1)
    await plans.runDuePlans(at)
    assert.equal((await runsOf(id))[0].status, "done")
    assert.equal((await M.Plan.findById(id).lean())!.consecutiveFailures, 1, "finishing it again didn't count it twice")
    assert.equal(await notices(run), 1)

    for (let i = 0; i < 2; i++) {
      await makeDue(id)
      await plans.runDuePlans(at)
    }
    const paused = (await M.Plan.findById(id).lean())!
    assert.equal(paused.status, "paused")
    assert.equal(paused.consecutiveFailures, 3)
    const runs = await runsOf(id)
    assert.equal(runs.length, 3)
    assert.equal(String(paused.pausedByRun), String(runs[2]._id))
    assert.equal(await M.Notification.countDocuments({ user: arben, title: "Plan paused: Internet, empty wallet" }), 1)
  })

  it("a plan already failing before runs were recorded keeps its count: one more failure pauses it", async () => {
    const empty = await wallet.createFamilyWallet(arben, "Empty, legacy")
    const id = await duePlan("Internet, legacy streak", empty._id.toString())
    // As stored before this release: two failures in a row, no runs, no carried count.
    await M.Plan.updateOne({ _id: id }, { $set: { consecutiveFailures: 2 }, $unset: { carriedFailures: 1 } })
    await plans.runDuePlans()
    const plan = (await M.Plan.findById(id).lean())!
    assert.equal(plan.carriedFailures, 2)
    assert.equal(plan.consecutiveFailures, 3)
    assert.equal(plan.status, "paused")
    assert.equal(await M.Notification.countDocuments({ user: arben, title: "Plan paused: Internet, legacy streak" }), 1)
  })

  it("a legacy count is dropped when the customer resumes the plan", async () => {
    const empty = await wallet.createFamilyWallet(arben, "Empty, legacy resumed")
    const id = await duePlan("Internet, legacy resumed", empty._id.toString())
    await M.Plan.updateOne({ _id: id }, { $set: { consecutiveFailures: 2, status: "paused" }, $unset: { carriedFailures: 1 } })
    await plans.setPlanStatus(arben, id.toString(), "active")
    await makeDue(id)
    await plans.runDuePlans()
    const plan = (await M.Plan.findById(id).lean())!
    assert.equal(plan.status, "active")
    assert.equal(plan.consecutiveFailures, 1)
  })

  it("failures before the customer resumed the plan don't count toward pausing it again", async () => {
    const empty = await wallet.createFamilyWallet(arben, "Empty again")
    const id = await duePlan("Internet, resumed", empty._id.toString())
    for (let i = 0; i < 2; i++) {
      await makeDue(id)
      await plans.runDuePlans()
    }
    assert.equal((await M.Plan.findById(id).lean())!.consecutiveFailures, 2)
    await plans.setPlanStatus(arben, id.toString(), "paused")
    await plans.setPlanStatus(arben, id.toString(), "active")
    await makeDue(id)
    await plans.runDuePlans()
    const plan = (await M.Plan.findById(id).lean())!
    assert.equal(plan.status, "active", "one failure since resuming, not three")
    assert.equal(plan.consecutiveFailures, 1)
  })
})
