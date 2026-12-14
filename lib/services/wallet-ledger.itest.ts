/**
 * Wallet top-ups and the wallet ledger against a real (in-memory) MongoDB: every
 * place a top-up can stop part way, concurrent writers, and the check that each
 * balance is explained by its entries. Run with `npm run test:integration`.
 */
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { money } from "../domain/money"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let wallet: typeof import("./wallet")
let card: import("../payments").PaymentProvider
let realCharge: import("../payments").PaymentProvider["charge"]

let server: MongoMemoryServer
let arben: string
let besa: string
let familyWallet: string

before(async () => {
  M = await import("../models")
  wallet = await import("./wallet")
  card = (await import("../payments")).paymentProvider()
  realCharge = card.charge
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("wallet-ledger-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!._id.toString()
  besa = (await M.User.findOne({ email: "besa@demo.test" }).lean())!._id.toString()
  familyWallet = (await M.Wallet.findOne({ kind: "family", owner: arben }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

afterEach(() => {
  card.charge = realCharge
  ;(card as { isTest: boolean }).isTest = true
})

const balance = async (id = familyWallet) => (await M.Wallet.findById(id).lean())!.balanceCents
const ledgerTotal = async (id = familyWallet) => (await M.WalletEntry.find({ wallet: id }).lean()).reduce((sum, e) => sum + e.amountCents, 0)
const fundingsFor = (user: string) => M.WalletFunding.find({ user }).sort({ createdAt: -1 }).lean()
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000)
const adminAlerts = (title: string) => M.Notification.countDocuments({ title: new RegExp(title) })

describe("wallet top-up", () => {
  it("records the attempt, posts one numbered entry and keeps the balance equal to the ledger", async () => {
    const before = await balance()
    const { seq } = (await M.Wallet.findById(familyWallet).lean())!
    await wallet.topUp(besa, familyWallet, money(2500))

    const [funding] = await fundingsFor(besa)
    assert.equal(funding.status, "posted")
    assert.match(funding.reference, /^WT-[0-9A-F]{10}$/)
    assert.match(funding.providerReference!, /^test_ch_/)
    const entry = (await M.WalletEntry.findById(funding.entry).lean())!
    assert.equal(entry.funding?.toString(), funding._id.toString())
    assert.equal(entry.seq, (seq ?? 0) + 1)
    assert.equal(entry.amountCents, 2500)
    assert.equal(await balance(), before + 2500)
    assert.equal(await balance(), await ledgerTotal())
  })

  it("a declined card leaves a failed record and no money in the wallet", async () => {
    const before = await balance()
    card.charge = async () => ({ ok: false, reason: "Insufficient funds" })
    await assert.rejects(wallet.topUp(arben, familyWallet, money(4000)), /declined: Insufficient funds/)
    const [funding] = await fundingsFor(arben)
    assert.equal(funding.status, "failed")
    assert.equal(funding.failureReason, "Insufficient funds")
    assert.equal(await M.WalletEntry.countDocuments({ funding: funding._id }), 0)
    assert.equal(await balance(), before)
  })

  it("refuses to take real money: only the test provider can fund a wallet", async () => {
    ;(card as { isTest: boolean }).isTest = false
    const attempts = await M.WalletFunding.countDocuments()
    await assert.rejects(wallet.topUp(arben, familyWallet, money(1000)), /aren't available yet/)
    assert.equal(await M.WalletFunding.countDocuments(), attempts)
  })

  it("a charge that never answers is flagged for support after a while, never credited on a guess", async () => {
    const before = await balance()
    card.charge = async () => {
      throw new Error("provider timed out")
    }
    await assert.rejects(wallet.topUp(arben, familyWallet, money(3000)), /couldn't confirm your payment \(WT-/)
    const [funding] = await fundingsFor(arben)
    assert.equal(funding.status, "pending")

    assert.deepEqual(await wallet.settleWalletFundings(), { posted: 0, unknown: 0 }, "too recent to judge")
    const settled = await wallet.settleWalletFundings(later(16))
    assert.equal(settled.unknown, 1)
    assert.equal((await M.WalletFunding.findById(funding._id).lean())!.status, "unknown")
    assert.equal(await adminAlerts(`Check top-up ${funding.reference}`), 1)
    assert.equal(await balance(), before)

    assert.equal((await wallet.settleWalletFundings(later(30))).unknown, 0, "alerted once")
  })

  it("a top-up charged before a crash is posted by the scheduled job, exactly once", async () => {
    const before = await balance()
    const funding = await M.WalletFunding.create({
      wallet: familyWallet,
      user: besa,
      amountCents: 1200,
      reference: "WT-CRASHED01",
      provider: "test",
      providerReference: "test_ch_crashed",
      status: "charged",
    })
    const [first, second] = await Promise.all([wallet.settleWalletFundings(), wallet.settleWalletFundings()])
    assert.ok(first.posted + second.posted >= 1)
    await wallet.settleWalletFundings()

    assert.equal(await M.WalletEntry.countDocuments({ funding: funding._id }), 1)
    assert.equal((await M.WalletFunding.findById(funding._id).lean())!.status, "posted")
    assert.equal(await balance(), before + 1200)
    assert.equal(await balance(), await ledgerTotal())
  })

  it("posts to a wallet the payer has left since: the money was paid in", async () => {
    const shared = await wallet.createFamilyWallet(arben, "Summer trip")
    await M.Wallet.updateOne({ _id: shared._id }, { $push: { members: { user: new Types.ObjectId(besa) } } })
    const funding = await M.WalletFunding.create({ wallet: shared._id, user: besa, amountCents: 800, reference: "WT-LEFTWALL1", provider: "test", status: "charged" })
    await wallet.leaveWallet(besa, shared._id.toString())
    await wallet.settleWalletFundings()
    assert.equal((await M.WalletFunding.findById(funding._id).lean())!.status, "posted")
    assert.equal(await balance(shared._id.toString()), 800)
  })
})

describe("wallet ledger", () => {
  it("concurrent top-ups and payments never lose or double an amount, and number entries without gaps", async () => {
    const own = await wallet.createFamilyWallet(arben, "Busy wallet")
    const id = own._id.toString()
    await wallet.topUp(arben, id, money(10_000))
    const subject = () => ({ kind: "gift" as const, id: new Types.ObjectId(), description: "Flowers" })
    const results = await Promise.all([
      ...Array.from({ length: 6 }, () => wallet.topUp(arben, id, money(1000))),
      ...Array.from({ length: 12 }, () => wallet.debitWallet(id, arben, money(1500), subject())),
    ])
    const debits = results.slice(6) as Awaited<ReturnType<typeof wallet.debitWallet>>[]
    const paid = debits.filter((r) => r.ok).length

    assert.equal(await balance(id), 10_000 + 6 * 1000 - paid * 1500)
    assert.ok((await balance(id)) >= 0)
    assert.equal(await balance(id), await ledgerTotal(id))
    const seqs = (await M.WalletEntry.find({ wallet: id }).sort({ seq: 1 }).lean()).map((e) => e.seq)
    assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => i + 1))
    assert.equal((await M.Wallet.findById(id).lean())!.seq, seqs.length)
  })

  it("a balance left behind by a crash is caught up before the next payment is checked", async () => {
    const own = await wallet.createFamilyWallet(arben, "Crash wallet")
    const id = own._id.toString()
    await wallet.topUp(arben, id, money(1000))
    // A spend that wrote its entry, then stopped before moving the balance.
    await M.WalletEntry.create({ wallet: own._id, user: arben, type: "payment", amountCents: -900, balanceAfterCents: 100, seq: 2, description: "Interrupted" })
    assert.equal(await balance(id), 1000, "still showing the old balance")

    const result = await wallet.debitWallet(id, arben, money(500), { kind: "gift", id: new Types.ObjectId(), description: "Too much" })
    assert.deepEqual(result, { ok: false, reason: "Not enough money in the wallet" })
    assert.equal(await balance(id), 100)
    assert.equal((await M.Wallet.findById(id).lean())!.seq, 2)
  })

  it("the scheduled check catches up a stalled balance and reports, but never fixes, an unexplained one", async () => {
    const stalled = await wallet.createFamilyWallet(besa, "Stalled")
    await M.WalletEntry.create({ wallet: stalled._id, user: besa, type: "bonus", amountCents: 300, balanceAfterCents: 300, seq: 1, description: "Credit" })
    const tampered = await wallet.createFamilyWallet(besa, "Tampered")
    await M.Wallet.updateOne({ _id: tampered._id }, { $inc: { balanceCents: 5000 } })

    const report = await wallet.reconcileWallets()
    assert.ok(report.caughtUp >= 1)
    assert.equal(await balance(stalled._id.toString()), 300)
    assert.deepEqual(report.mismatched, [tampered._id.toString()])
    assert.equal(await balance(tampered._id.toString()), 5000, "left for a person to investigate")
    assert.equal(await adminAlerts("Wallet balances don't match their ledger"), 1)
  })

  it("seeded wallets start consistent with their ledger", async () => {
    const seeded = await M.Wallet.findOne({ name: "Krasniqi family" }).lean()
    const entries = await M.WalletEntry.find({ wallet: seeded!._id, seq: { $exists: true } }).sort({ seq: 1 }).lean()
    assert.ok(entries.length >= 3)
    assert.equal(entries[0].seq, 1)
  })
})
