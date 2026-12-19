/**
 * The webhook inbox against a real (in-memory) MongoDB, through the route itself:
 * signatures checked on the raw body, events stored once, then applied to payment
 * attempts or sent to support. Run with `npm run test:integration`.
 */
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { gate, stallFirstQuery } from "./test-gates"

// Made per run: a literal would look like a leaked key to the secret scan.
const SECRET = randomBytes(32).toString("hex")
process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"
process.env.TEST_WEBHOOK_SECRET = SECRET

let M: typeof import("../models")
let records: typeof import("./payment-records")
let route: typeof import("../../app/api/webhooks/[provider]/route")
let sign: typeof import("../domain/webhook-signature")
let envModule: typeof import("../env")
let server: MongoMemoryServer
let arben: Types.ObjectId

before(async () => {
  M = await import("../models")
  records = await import("./payment-records")
  route = await import("../../app/api/webhooks/[provider]/route")
  sign = await import("../domain/webhook-signature")
  envModule = await import("../env")
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("webhook-tests"))
  // The route's connectDB() reuses this connection (lib/db.ts keeps it on globalThis).
  const db = globalThis as unknown as { __mongoose?: { conn: unknown; promise: unknown } }
  db.__mongoose = Object.assign(db.__mongoose ?? {}, { conn: mongoose, promise: null })
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!._id
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

afterEach(() => {
  envModule.resetEnvForTests()
})

const nowSeconds = () => Math.floor(Date.now() / 1000)

function post(body: string, opts: { provider?: string; signature?: string | null; secret?: string; at?: number } = {}) {
  const headers = new Headers({ "content-type": "application/json" })
  const signature = opts.signature === undefined ? sign.signatureHeader(opts.secret ?? SECRET, opts.at ?? nowSeconds(), body) : opts.signature
  if (signature !== null) headers.set("x-test-signature", signature)
  const provider = opts.provider ?? "test"
  return route.POST(new Request(`http://localhost/api/webhooks/${provider}`, { method: "POST", headers, body }), { params: Promise.resolve({ provider }) })
}

const event = (type: string, data: Record<string, unknown>, id = `evt_${randomUUID()}`) => JSON.stringify({ id, type, data })

let n = 0
async function attempt(fields: Partial<{ status: "pending" | "succeeded" | "failed" | "unknown"; providerReference: string; flaggedUnknownAt: Date }> = {}) {
  n++
  return (
    await M.PaymentAttempt.create({
      type: "charge",
      customer: arben,
      subjectKind: "gift",
      subjectId: new Types.ObjectId(),
      subjectReference: `GF-WH${String(n).padStart(4, "0")}`,
      description: "Flowers",
      amountCents: 3599,
      method: "card",
      provider: "test",
      idempotencyKey: `pa_${randomUUID().replaceAll("-", "")}`,
      status: "unknown",
      // As settlePaymentAttempts leaves it when it gives an attempt up as unknown.
      ...((fields.status ?? "unknown") === "unknown" && { flaggedUnknownAt: new Date() }),
      ...fields,
    })
  ).toObject()
}

const stored = (eventId: string) => M.ProviderEvent.findOne({ provider: "test", eventId }).lean()
const idOf = (body: string) => (JSON.parse(body) as { id: string }).id

describe("webhook signatures", () => {
  it("a correctly signed event is stored once and acknowledged", async () => {
    const a = await attempt()
    const body = event("charge.succeeded", { idempotencyKey: a.idempotencyKey, providerReference: "test_ch_ok1", amountCents: 3599, currency: "EUR" })
    const res = await post(body)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { received: true, duplicate: false })
    const e = (await stored(idOf(body)))!
    assert.equal(e.signatureVerified, true)
    assert.equal(e.status, "processed")
  })

  it("a bad, missing, foreign or stale signature is refused and nothing is stored", async () => {
    const body = event("charge.succeeded", { amountCents: 100, currency: "EUR" })
    assert.equal((await post(body, { signature: null })).status, 401)
    assert.equal((await post(body, { secret: `${SECRET}-other` })).status, 401)
    assert.equal((await post(body, { at: nowSeconds() - 10 * 60 })).status, 401)
    assert.equal((await post(body, { signature: "t=1,v1=nothex" })).status, 401)
    assert.equal(await stored(idOf(body)), null)
  })

  it("a body changed after signing is refused", async () => {
    const body = event("charge.failed", { amountCents: 100, currency: "EUR" })
    const signature = sign.signatureHeader(SECRET, nowSeconds(), body)
    const res = await post(body.replace('"amountCents":100', '"amountCents":1'), { signature })
    assert.equal(res.status, 401)
    assert.equal(await stored(idOf(body)), null)
  })

  it("a signed body that isn't a valid event is refused with 400, and not stored", async () => {
    assert.equal((await post("not json")).status, 400)
    assert.equal((await post(JSON.stringify({ id: "evt_nodata", type: "charge.succeeded" }))).status, 400)
    assert.equal(await stored("evt_nodata"), null)
  })

  it("a body over the size limit is refused before it's read as an event", async () => {
    const body = event("charge.succeeded", { amountCents: 1, currency: "EUR", note: "x".repeat(70 * 1024) })
    assert.equal((await post(body)).status, 413)
  })

  it("a body with no declared length stops being read at the limit", async () => {
    let sent = 0
    const chunk = new Uint8Array(16 * 1024).fill(120)
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength
        // A sender that would go on far past the limit if allowed to.
        if (sent > 10 * 1024 * 1024) controller.close()
        else controller.enqueue(chunk)
      },
    })
    const request = new Request("http://localhost/api/webhooks/test", { method: "POST", body: endless, duplex: "half" } as RequestInit)
    const res = await route.POST(request, { params: Promise.resolve({ provider: "test" }) })
    assert.equal(res.status, 413)
    assert.ok(sent < 200 * 1024, `read ${sent} bytes`)
  })

  it("an unknown provider, or the test provider without a secret, gets 404", async () => {
    const body = event("charge.succeeded", { amountCents: 1, currency: "EUR" })
    assert.equal((await post(body, { provider: "stripe" })).status, 404)
    delete process.env.TEST_WEBHOOK_SECRET
    envModule.resetEnvForTests()
    try {
      assert.equal((await post(body)).status, 404)
    } finally {
      process.env.TEST_WEBHOOK_SECRET = SECRET
    }
  })

  it("test webhooks are refused in production, even with the old ALLOW_TEST_PAYMENTS opt-in, and accepted on a demo deployment", async () => {
    const { webhookAdapter } = await import("../webhooks")
    const vars = process.env as Record<string, string | undefined>
    const keys = ["NODE_ENV", "MONGODB_URI", "APP_ENV", "ALLOW_TEST_PAYMENTS"]
    const saved = keys.map((key) => [key, vars[key]] as const)
    Object.assign(vars, { NODE_ENV: "production", MONGODB_URI: "mongodb://unused", ALLOW_TEST_PAYMENTS: "true" })
    delete vars.APP_ENV
    try {
      envModule.resetEnvForTests()
      assert.equal(webhookAdapter("test"), null)
      vars.APP_ENV = "demo"
      envModule.resetEnvForTests()
      assert.notEqual(webhookAdapter("test"), null)
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete vars[key]
        else vars[key] = value
      }
      envModule.resetEnvForTests()
    }
  })
})

describe("the inbox", () => {
  it("if telling support a payment was confirmed fails, the scheduled job tells them", async () => {
    const a = await attempt()
    const body = event("charge.succeeded", { idempotencyKey: a.idempotencyKey, providerReference: "test_ch_alert", amountCents: 3599, currency: "EUR" })
    const create = M.Notification.create.bind(M.Notification)
    M.Notification.create = (async () => {
      throw new Error("notifications unavailable")
    }) as unknown as typeof M.Notification.create
    try {
      assert.equal((await post(body)).status, 200)
    } finally {
      M.Notification.create = create
    }
    // The payment itself is settled; only the alert is owed.
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "succeeded")
    assert.equal((await stored(idOf(body)))!.status, "processed")
    const title = `Payment ${a.subjectReference} confirmed`
    assert.equal(await M.Notification.countDocuments({ title }), 0)

    await records.settlePaymentAttempts()
    await records.settlePaymentAttempts()
    assert.equal(await M.Notification.countDocuments({ title }), await M.User.countDocuments({ role: "admin", status: "active" }))
  })

  it("settles an attempt that never stored an answer, writes the ledger and tells support", async () => {
    const a = await attempt()
    const body = event("charge.succeeded", { idempotencyKey: a.idempotencyKey, providerReference: "test_ch_late", amountCents: 3599, currency: "EUR" })
    assert.equal((await post(body)).status, 200)
    const settled = (await M.PaymentAttempt.findById(a._id).lean())!
    assert.equal(settled.status, "succeeded")
    assert.equal(settled.providerReference, "test_ch_late")
    assert.equal(await M.Transaction.countDocuments({ attempt: a._id, status: "succeeded" }), 1)
    assert.equal(await M.Notification.countDocuments({ title: `Payment ${a.subjectReference} confirmed` }), await M.User.countDocuments({ role: "admin", status: "active" }))
    assert.ok((await M.PaymentAttempt.findById(a._id).lean())!.resolvedAlertAt)
    assert.equal(String((await stored(idOf(body)))!.attempt), String(a._id))
  })

  it("a redelivered event is acknowledged as a duplicate and not handled again", async () => {
    const a = await attempt()
    const body = event("charge.failed", { idempotencyKey: a.idempotencyKey, amountCents: 3599, currency: "EUR", reason: "Insufficient funds" })
    await post(body)
    const res = await post(body)
    assert.deepEqual(await res.json(), { received: true, duplicate: true })
    assert.equal(await M.ProviderEvent.countDocuments({ eventId: idOf(body) }), 1)
    assert.equal((await stored(idOf(body)))!.attempts, 1)
    const failed = (await M.PaymentAttempt.findById(a._id).lean())!
    assert.equal(failed.status, "failed")
    assert.equal(failed.failureReason, "Insufficient funds")
  })

  it("the same event delivered five times at once is stored once and written to the ledger once", async () => {
    const a = await attempt()
    const body = event("charge.succeeded", { idempotencyKey: a.idempotencyKey, providerReference: "test_ch_race", amountCents: 3599, currency: "EUR" })
    const results = await Promise.all(Array.from({ length: 5 }, () => post(body).then((r) => r.json() as Promise<{ duplicate: boolean }>)))
    assert.equal(results.filter((r) => !r.duplicate).length, 1)
    assert.equal(await M.ProviderEvent.countDocuments({ eventId: idOf(body) }), 1)
    assert.equal(await M.Transaction.countDocuments({ attempt: a._id }), 1)
  })

  it("an event that agrees with what we recorded changes nothing", async () => {
    const a = await attempt({ status: "succeeded", providerReference: "test_ch_same" })
    const body = event("charge.succeeded", { providerReference: "test_ch_same", amountCents: 3599, currency: "EUR" })
    await post(body)
    assert.equal((await stored(idOf(body)))!.status, "processed")
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "succeeded")
  })

  it("an event that contradicts our records is never applied, and goes to support once", async () => {
    const a = await attempt({ status: "succeeded", providerReference: "test_ch_disagree" })
    const body = event("charge.failed", { idempotencyKey: a.idempotencyKey, amountCents: 3599, currency: "EUR" })
    await post(body)
    const e = (await stored(idOf(body)))!
    assert.equal(e.status, "needs_review")
    assert.match(e.lastError!, /Provider says failed; we recorded succeeded/)
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "succeeded")
    await records.retryProviderEvents()
    assert.equal(await M.Notification.countDocuments({ title: `Check test event ${e.eventId}` }), await M.User.countDocuments({ role: "admin", status: "active" }))
  })

  it("a late 'failed' notice for a paid order leaves the order paid and with the shop", async () => {
    const orders = await import("./orders")
    const owner = (await M.User.findById(arben).lean())!
    const recipient = (await M.Recipient.findOne({ owner: owner._id }).lean())!
    const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
    const product = (await M.Product.findOne({ vendor: flora._id }).lean())!
    const deliveryDate = new Date(Date.now() + 2 * 24 * 60 * 60_000)
    const order = await orders.placeGiftOrder(arben.toString(), { productId: product._id.toString(), quantity: 1, recipientId: recipient._id.toString(), deliveryDate })
    const paid = (await M.PaymentAttempt.findOne({ subjectId: order._id, type: "charge" }).lean())!
    assert.equal(paid.status, "succeeded")

    const body = event("charge.failed", { idempotencyKey: paid.idempotencyKey, amountCents: paid.amountCents, currency: "EUR" })
    await post(body)
    assert.equal((await stored(idOf(body)))!.status, "needs_review")
    const after = (await M.GiftOrder.findById(order._id).lean())!
    assert.equal(after.paymentStatus, "paid")
    assert.equal(after.fulfilmentStatus, "pending_acceptance")
    assert.equal((await M.PaymentAttempt.findById(paid._id).lean())!.status, "succeeded")
    assert.equal(await M.Transaction.countDocuments({ subjectId: order._id, type: "charge", status: "succeeded" }), 1)
  })

  it("an event for a different amount is never applied", async () => {
    const a = await attempt()
    const body = event("charge.succeeded", { idempotencyKey: a.idempotencyKey, providerReference: "test_ch_amount", amountCents: 1, currency: "EUR" })
    await post(body)
    assert.equal((await stored(idOf(body)))!.status, "needs_review")
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "unknown")
  })

  it("events about no payment of ours, or of a type nothing acts on, are kept as ignored", async () => {
    const stranger = event("charge.succeeded", { idempotencyKey: "pa_not_ours", providerReference: "test_ch_none", amountCents: 3599, currency: "EUR" })
    const other = event("customer.updated", { amountCents: 1, currency: "EUR" })
    await post(stranger)
    await post(other)
    assert.equal((await stored(idOf(stranger)))!.status, "ignored")
    assert.equal((await stored(idOf(other)))!.status, "ignored")
  })

  it("an event that fails to apply is still acknowledged, then retried by the scheduled job once its backoff has passed", async () => {
    const a = await attempt()
    const body = event("charge.succeeded", { idempotencyKey: a.idempotencyKey, providerReference: "test_ch_retry", amountCents: 3599, currency: "EUR" })
    const findOne = M.PaymentAttempt.findOne.bind(M.PaymentAttempt)
    M.PaymentAttempt.findOne = (() => {
      throw new Error("database unavailable")
    }) as unknown as typeof M.PaymentAttempt.findOne
    try {
      assert.equal((await post(body)).status, 200)
    } finally {
      M.PaymentAttempt.findOne = findOne
    }
    const failed = (await stored(idOf(body)))!
    assert.equal(failed.status, "failed")
    assert.match(failed.lastError!, /database unavailable/)

    const summary = await records.retryProviderEvents(new Date(Date.now() + 5 * 60_000))
    assert.ok(summary.processed >= 1)
    assert.equal((await stored(idOf(body)))!.status, "processed")
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "succeeded")
  })
})

/** Stores a signed event as the route does, without handling it. */
async function inbox(body: string) {
  const parsed = JSON.parse(body) as { id: string; type: string; data: { providerReference?: string } }
  const { event: stored } = await records.recordProviderEvent({ provider: "test", eventId: parsed.id, type: parsed.type, providerReference: parsed.data.providerReference, payload: parsed, signatureVerified: true })
  return stored
}

/** Makes every payment attempt lookup fail, as if the database were down. Returns the undo. */
function failLookups() {
  const findOne = M.PaymentAttempt.findOne
  M.PaymentAttempt.findOne = (() => {
    throw new Error("database unavailable")
  }) as unknown as typeof M.PaymentAttempt.findOne
  return () => {
    M.PaymentAttempt.findOne = findOne
  }
}

const admins = () => M.User.countDocuments({ role: "admin", status: "active" })
const charge = (a: { idempotencyKey: string }, reference: string) => event("charge.succeeded", { idempotencyKey: a.idempotencyKey, providerReference: reference, amountCents: 3599, currency: "EUR" })

describe("the inbox worker: leases, backoff and dead letters (review finding DC-007)", () => {
  it("while one worker handles an event, neither another worker nor the scheduled job can claim it", async () => {
    const a = await attempt()
    const e = await inbox(charge(a, "test_ch_held"))
    const inside = gate()
    const release = gate()
    const restore = stallFirstQuery(M.PaymentAttempt, "findOne", inside.open, release.passed)
    try {
      const first = records.processProviderEvent(e._id)
      await inside.passed
      assert.equal(await records.processProviderEvent(e._id), null)
      await records.retryProviderEvents()
      const held = (await stored(e.eventId))!
      assert.equal(held.status, "processing")
      assert.equal(held.attempts, 1, "claimed once")
      release.open()
      assert.equal(await first, "processed")
    } finally {
      restore()
    }
    const done = (await stored(e.eventId))!
    assert.equal(done.status, "processed")
    assert.equal(done.attempts, 1)
    assert.equal(done.leaseUntil, undefined, "the lease is given up")
    assert.equal(await M.Transaction.countDocuments({ attempt: a._id }), 1)
  })

  it("two scheduled runs at once share the due events out: each is handled once", async () => {
    const payments = await Promise.all([1, 2, 3].map(() => attempt()))
    const events = await Promise.all(payments.map((a, i) => inbox(charge(a, `test_ch_pair_${i}`))))
    await Promise.all([records.retryProviderEvents(), records.retryProviderEvents()])
    for (const [i, e] of events.entries()) {
      const done = (await stored(e.eventId))!
      assert.equal(done.status, "processed")
      assert.equal(done.attempts, 1, "claimed by one run only")
      assert.equal(await M.Transaction.countDocuments({ attempt: payments[i]._id }), 1)
    }
  })

  it("an event whose worker stopped part way is taken over once its lease runs out, and not before", async () => {
    const a = await attempt()
    const e = await inbox(charge(a, "test_ch_stopped"))
    // As a worker that stopped mid-way leaves it: claimed, under a lease nobody renews.
    const claimedAt = new Date()
    await M.ProviderEvent.updateOne({ _id: e._id }, { $set: { status: "processing", leaseUntil: new Date(claimedAt.getTime() + records.EVENT_LEASE_MS) }, $inc: { attempts: 1 } })
    assert.equal(await records.processProviderEvent(e._id), null)
    await records.retryProviderEvents()
    assert.equal((await stored(e.eventId))!.attempts, 1, "left alone while the lease holds")

    await records.retryProviderEvents(new Date(claimedAt.getTime() + records.EVENT_LEASE_MS + 1000))
    const done = (await stored(e.eventId))!
    assert.equal(done.status, "processed")
    assert.equal(done.attempts, 2)
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "succeeded")
    assert.equal(await M.Transaction.countDocuments({ attempt: a._id }), 1)
  })

  it("a worker whose lease ran out can't overwrite what the worker that took over recorded", async () => {
    const a = await attempt()
    const e = await inbox(charge(a, "test_ch_overtaken"))
    const inside = gate()
    const release = gate()
    // The first worker hangs, then fails: its outcome would undo the other's if it were written.
    const restore = stallFirstQuery(M.PaymentAttempt, "findOne", inside.open, release.passed, new Error("connection reset"))
    try {
      const slow = records.processProviderEvent(e._id)
      await inside.passed
      const pastItsLease = new Date(Date.now() + records.EVENT_LEASE_MS + 60_000)
      assert.equal(await records.processProviderEvent(e._id, { now: pastItsLease }), "processed")
      release.open()
      assert.equal(await slow, null, "its failure isn't recorded")
    } finally {
      restore()
    }
    const done = (await stored(e.eventId))!
    assert.equal(done.status, "processed")
    assert.equal(done.attempts, 2)
    assert.equal(done.lastError, undefined)
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "succeeded")
  })

  it("a worker renews its lease while handling runs long, so the event isn't taken from it", async () => {
    const a = await attempt()
    const e = await inbox(charge(a, "test_ch_long"))
    const inside = gate()
    const release = gate()
    const leaseMs = 600
    const restore = stallFirstQuery(M.PaymentAttempt, "findOne", inside.open, release.passed)
    try {
      const slow = records.processProviderEvent(e._id, { leaseMs })
      await inside.passed
      await new Promise((resolve) => setTimeout(resolve, 3 * leaseMs))
      assert.equal(await records.processProviderEvent(e._id, { leaseMs }), null, "still held, long after the first lease would have run out")
      assert.ok((await stored(e.eventId))!.leaseUntil! > new Date())
      release.open()
      assert.equal(await slow, "processed")
    } finally {
      restore()
    }
    assert.equal((await stored(e.eventId))!.attempts, 1)
  })

  it("an event that fails is tried again only once its backoff has passed", async () => {
    const a = await attempt()
    const e = await inbox(charge(a, "test_ch_backoff"))
    const failedAt = new Date()
    const restore = failLookups()
    try {
      assert.equal(await records.processProviderEvent(e._id, { now: failedAt }), "failed")
    } finally {
      restore()
    }
    const delay = (await stored(e.eventId))!.nextAttemptAt.getTime() - failedAt.getTime()
    // One minute after the first failure, give or take 20% jitter (retryDelayMs).
    assert.ok(delay >= 48_000 && delay <= 72_000, `tried again after ${delay} ms`)

    await records.retryProviderEvents(new Date(failedAt.getTime() + 30_000))
    assert.equal((await stored(e.eventId))!.attempts, 1, "not before its time")
    await records.retryProviderEvents(new Date(failedAt.getTime() + 2 * 60_000))
    const done = (await stored(e.eventId))!
    assert.equal(done.status, "processed")
    assert.equal(done.attempts, 2)
  })

  it("an event that keeps failing is dead-lettered after its last try: support is told once, and it's left alone", async () => {
    const a = await attempt()
    const e = await inbox(charge(a, "test_ch_dead"))
    let at = Date.now()
    const restore = failLookups()
    try {
      assert.equal(await records.processProviderEvent(e._id, { now: new Date(at) }), "failed")
      for (let tried = 1; tried < records.MAX_EVENT_ATTEMPTS; tried++) {
        at += 2 * 60 * 60_000
        await records.retryProviderEvents(new Date(at))
      }
    } finally {
      restore()
    }
    const dead = (await stored(e.eventId))!
    assert.equal(dead.status, "dead_letter")
    assert.equal(dead.attempts, records.MAX_EVENT_ATTEMPTS)
    assert.match(dead.lastError!, /database unavailable/)
    const title = `Check test event ${e.eventId}`
    assert.equal(await M.Notification.countDocuments({ title }), await admins())
    assert.match((await M.Notification.findOne({ title }).lean())!.body, /Gave up after 5 tries: database unavailable/)

    // Nothing tries it again, now that the database is back, and nobody is told twice.
    await records.retryProviderEvents(new Date(at + 24 * 60 * 60_000))
    assert.equal((await stored(e.eventId))!.attempts, records.MAX_EVENT_ATTEMPTS)
    assert.equal(await M.Notification.countDocuments({ title }), await admins())
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "unknown")
  })

  it("an event whose worker stopped on its last try is dead-lettered once the lease runs out, and support is told", async () => {
    const a = await attempt()
    const e = await inbox(charge(a, "test_ch_poison"))
    const claimedAt = new Date()
    await M.ProviderEvent.updateOne({ _id: e._id }, { $set: { status: "processing", attempts: records.MAX_EVENT_ATTEMPTS, leaseUntil: new Date(claimedAt.getTime() + records.EVENT_LEASE_MS) } })
    const summary = await records.retryProviderEvents(new Date(claimedAt.getTime() + records.EVENT_LEASE_MS + 1000))
    assert.ok(summary.deadLettered >= 1)
    const dead = (await stored(e.eventId))!
    assert.equal(dead.status, "dead_letter")
    assert.equal(dead.attempts, records.MAX_EVENT_ATTEMPTS, "not tried again")
    assert.equal(dead.leaseUntil, undefined)
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "unknown")
    assert.equal(await M.Notification.countDocuments({ title: `Check test event ${e.eventId}` }), await admins())
  })

  it("support is alerted once even when a run stops between sending the alert and marking it sent", async () => {
    const a = await attempt({ status: "succeeded", providerReference: "test_ch_alert_once" })
    const e = await inbox(event("charge.failed", { idempotencyKey: a.idempotencyKey, amountCents: 3599, currency: "EUR" }))
    const updateOne = M.ProviderEvent.updateOne
    M.ProviderEvent.updateOne = function (this: unknown, ...args: unknown[]) {
      if ((args[1] as { $set?: { alertedAt?: Date } } | undefined)?.$set?.alertedAt) throw new Error("process stopped")
      return (updateOne as (...a: unknown[]) => unknown).apply(this, args)
    } as unknown as typeof M.ProviderEvent.updateOne
    try {
      assert.equal(await records.processProviderEvent(e._id), "needs_review")
    } finally {
      M.ProviderEvent.updateOne = updateOne
    }
    const title = `Check test event ${e.eventId}`
    assert.equal(await M.Notification.countDocuments({ title }), await admins(), "sent")
    assert.equal((await stored(e.eventId))!.alertedAt, undefined, "but not marked sent")

    await Promise.all([records.retryProviderEvents(), records.retryProviderEvents()])
    assert.equal(await M.Notification.countDocuments({ title }), await admins(), "and not sent again")
    assert.ok((await stored(e.eventId))!.alertedAt)
  })

  it("events stored before leases are brought in: retried while they have tries left, dead-lettered when not", async () => {
    const payments = await Promise.all([1, 2, 3].map(() => attempt()))
    const [retried, exhausted, stuck] = payments.map((a, i) => JSON.parse(charge(a, `test_ch_legacy_${i}`)) as { id: string; type: string })
    // As the inbox stored them before this change: no nextAttemptAt, `failed` when out of tries, and
    // still `received` when the worker on the last try stopped before recording anything.
    const legacy = (payload: { id: string; type: string }, status: "received" | "failed", attempts: number) =>
      M.ProviderEvent.collection.insertOne({ provider: "test", eventId: payload.id, type: payload.type, payload, signatureVerified: true, status, attempts, lastError: "database unavailable", createdAt: new Date(), updatedAt: new Date() })
    await legacy(retried, "failed", 2)
    await legacy(exhausted, "failed", records.MAX_EVENT_ATTEMPTS)
    await legacy(stuck, "received", records.MAX_EVENT_ATTEMPTS)

    await records.retryProviderEvents()
    const done = (await stored(retried.id))!
    assert.equal(done.status, "processed")
    assert.equal(done.attempts, 3)
    assert.equal((await M.PaymentAttempt.findById(payments[0]._id).lean())!.status, "succeeded")
    for (const out of [exhausted, stuck]) {
      const dead = (await stored(out.id))!
      assert.equal(dead.status, "dead_letter", out.id)
      assert.equal(dead.attempts, records.MAX_EVENT_ATTEMPTS)
      assert.equal(await M.Notification.countDocuments({ title: `Check test event ${out.id}` }), await admins())
    }
    assert.equal((await M.PaymentAttempt.findById(payments[2]._id).lean())!.status, "unknown", "the stuck one isn't handled again")
  })

  it("a failed event backs off from when it failed, not from when it was claimed: handling can outlast the delay", async () => {
    const a = await attempt()
    const e = await inbox(charge(a, "test_ch_slow_failure"))
    const inside = gate()
    const release = gate()
    const restore = stallFirstQuery(M.PaymentAttempt, "findOne", inside.open, release.passed, new Error("connection reset"))
    const random = Math.random
    // No jitter: the first retry waits exactly 48 seconds (retryDelayMs).
    Math.random = () => 0
    let failedFrom = 0
    try {
      const slow = records.processProviderEvent(e._id)
      await inside.passed
      await new Promise((resolve) => setTimeout(resolve, 500))
      failedFrom = Date.now()
      release.open()
      assert.equal(await slow, "failed")
    } finally {
      Math.random = random
      restore()
    }
    const wait = (await stored(e.eventId))!.nextAttemptAt.getTime() - failedFrom
    assert.ok(wait >= 48_000, `tried again ${wait} ms after it failed`)
  })

  it("a claim made late in a long scheduled run still gets a full lease", async () => {
    const payments = await Promise.all([1, 2].map(() => attempt()))
    for (const [i, a] of payments.entries()) await inbox(charge(a, `test_ch_late_claim_${i}`))
    // Each claim: when it was made, and the lease it set.
    const claims: { at: number; leaseUntil: number }[] = []
    const findOneAndUpdate = M.ProviderEvent.findOneAndUpdate
    M.ProviderEvent.findOneAndUpdate = function (this: unknown, ...args: unknown[]) {
      const lease = (args[1] as { $set?: { leaseUntil?: Date } } | undefined)?.$set?.leaseUntil
      if (lease) claims.push({ at: Date.now(), leaseUntil: lease.getTime() })
      return (findOneAndUpdate as (...a: unknown[]) => unknown).apply(this, args)
    } as unknown as typeof M.ProviderEvent.findOneAndUpdate
    const release = gate()
    // The run's first event takes half a second to handle, so the next claim comes later in the run.
    const restore = stallFirstQuery(M.PaymentAttempt, "findOne", () => setTimeout(release.open, 500), release.passed)
    try {
      await records.retryProviderEvents()
    } finally {
      restore()
      M.ProviderEvent.findOneAndUpdate = findOneAndUpdate
    }
    assert.ok(claims.length >= 2, `${claims.length} claims`)
    for (const claim of claims) assert.ok(claim.leaseUntil >= claim.at + records.EVENT_LEASE_MS - 50, `a lease of ${claim.leaseUntil - claim.at} ms`)
  })
})
