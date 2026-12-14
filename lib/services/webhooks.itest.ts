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

  it("an event that fails to apply is still acknowledged, then retried by the scheduled job", async () => {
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

    const summary = await records.retryProviderEvents()
    assert.ok(summary.processed >= 1)
    assert.equal((await stored(idOf(body)))!.status, "processed")
    assert.equal((await M.PaymentAttempt.findById(a._id).lean())!.status, "succeeded")
  })
})
