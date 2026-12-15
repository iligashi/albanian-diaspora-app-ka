/**
 * Permission policy (roadmap task 11): every server action, called for real as every
 * kind of user. Pages and actions are only safe if *each* entry point checks the role,
 * the account status, the feature switch and the shop's approval, so this test calls
 * the exported actions themselves rather than the services behind them.
 *
 * Next's request APIs (cookies, redirect, revalidation) only exist inside a request,
 * so they are replaced with small stand-ins; everything else — session verification,
 * the database re-read in requireUser, the actions and services — is the real code.
 * Run with `npm run test:integration`. The policy is documented in
 * docs/architecture/permission-policy.md.
 */
import { after, before, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import type { Feature } from "./domain/features"
import type { Role } from "./models"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"

// ------------------------------------------------------------------ request stand-ins

let sessionToken: string | undefined
const cookieJar = { get: (name: string) => (sessionToken ? { name, value: sessionToken } : undefined), set() {}, delete() {} }
mock.module("next/headers", { namedExports: { cookies: async () => cookieJar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.7" }) } })

/** Next signals redirects and 404s by throwing an error with a digest; so do these. */
class NavigationSignal extends Error {
  constructor(readonly digest: string) {
    super(digest)
  }
}
mock.module("next/navigation", {
  namedExports: {
    redirect: (to: string) => {
      throw new NavigationSignal(`NEXT_REDIRECT;${to}`)
    },
    notFound: () => {
      throw new NavigationSignal("NEXT_NOT_FOUND")
    },
    unstable_rethrow: (error: unknown) => {
      if (error instanceof NavigationSignal) throw error
    },
  },
})
mock.module("next/cache", { namedExports: { revalidatePath() {}, revalidateTag() {} } })

// ------------------------------------------------------------------ actors

type ActorName = "anonymous" | "customer" | "vendor" | "admin" | "disabledCustomer" | "disabledAdmin"
const ACTORS: ActorName[] = ["anonymous", "customer", "vendor", "admin", "disabledCustomer", "disabledAdmin"]
const ROLE_OF: Record<ActorName, Role | null> = {
  anonymous: null,
  customer: "customer",
  vendor: "vendor",
  admin: "admin",
  disabledCustomer: "customer",
  disabledAdmin: "admin",
}

let server: MongoMemoryServer
let M: typeof import("./models")
let token: typeof import("./auth/token")
let sessions: typeof import("./services/sessions")
let resetEnvForTests: typeof import("./env").resetEnvForTests
const userIds = {} as Record<Exclude<ActorName, "anonymous">, string>

async function signInAs(actor: ActorName | { id: string; role: Role }) {
  if (actor === "anonymous") {
    sessionToken = undefined
    return
  }
  const { id, role } = typeof actor === "string" ? { id: userIds[actor], role: ROLE_OF[actor]! } : actor
  const sid = await sessions.startSession(id, "policy-test")
  sessionToken = await token.signSession({ sub: id, sid, role, name: "Policy Test" })
  return sid
}

function setFeatures(value: string) {
  process.env.FEATURES = value
  resetEnvForTests()
}

// ------------------------------------------------------------------ outcomes

type Outcome = `redirect:${string}` | "feature-off" | "not-found" | "reached"

/** What happened at the gates. "reached" means the request got past every gate (it may still fail validation). */
async function outcomeOf(call: () => Promise<unknown>): Promise<Outcome> {
  try {
    const result = (await call()) as { error?: string } | undefined
    return result?.error === "This isn't available yet." ? "feature-off" : "reached"
  } catch (error) {
    if (error instanceof NavigationSignal) {
      if (error.digest === "NEXT_NOT_FOUND") return "not-found"
      const to = error.digest.slice("NEXT_REDIRECT;".length)
      // A successful action may redirect to what it created; that still means it was reached.
      return ["/login", "/signout", "/dashboard", "/vendor", "/admin"].includes(to) ? `redirect:${to}` : "reached"
    }
    throw error
  }
}

// ------------------------------------------------------------------ the policy

type Gate = { roles: Role[] | "any"; feature?: Feature }
type Entry = { name: string; gate: Gate; call: () => Promise<unknown> }

const FAKE_ID = new Types.ObjectId().toString()
const empty = () => new FormData()

let ACTIONS: Entry[] = []

async function loadActions(): Promise<Entry[]> {
  const customer = await import("../app/(app)/customer-actions")
  const vendor = await import("../app/(app)/vendor/actions")
  const adminActions = await import("../app/(app)/admin/actions")
  const wallet = await import("../app/(app)/wallet/actions")
  const plans = await import("../app/(app)/plans/actions")
  const account = await import("../app/(app)/account-actions")
  const C: Role[] = ["customer"]
  const V: Role[] = ["vendor"]
  const A: Role[] = ["admin"]
  return [
    // customers
    { name: "saveRecipientAction", gate: { roles: C }, call: () => customer.saveRecipientAction(undefined, {}, empty()) },
    { name: "deleteRecipientAction", gate: { roles: C }, call: () => customer.deleteRecipientAction(FAKE_ID) },
    { name: "placeGiftOrderAction", gate: { roles: C }, call: () => customer.placeGiftOrderAction({}, empty()) },
    { name: "cancelGiftOrderAction", gate: { roles: C }, call: () => customer.cancelGiftOrderAction(FAKE_ID, "cancelled") },
    { name: "payBillAction", gate: { roles: C, feature: "bills" }, call: () => customer.payBillAction({}, empty()) },
    { name: "requestBookingAction", gate: { roles: C, feature: "bookings" }, call: () => customer.requestBookingAction({}, empty()) },
    { name: "cancelBookingAction", gate: { roles: C, feature: "bookings" }, call: () => customer.cancelBookingAction(FAKE_ID, "cancelled") },
    { name: "reviewBookingAction", gate: { roles: C, feature: "bookings" }, call: () => customer.reviewBookingAction({}, empty()) },
    { name: "createWalletAction", gate: { roles: C, feature: "wallets" }, call: () => wallet.createWalletAction({}, empty()) },
    { name: "topUpAction", gate: { roles: C, feature: "wallets" }, call: () => wallet.topUpAction({}, empty()) },
    { name: "inviteAction", gate: { roles: C, feature: "wallets" }, call: () => wallet.inviteAction({}, empty()) },
    { name: "respondToInviteAction", gate: { roles: C, feature: "wallets" }, call: () => wallet.respondToInviteAction(FAKE_ID, true) },
    { name: "leaveWalletAction", gate: { roles: C, feature: "wallets" }, call: () => wallet.leaveWalletAction(FAKE_ID) },
    { name: "setPlanStatusAction", gate: { roles: C, feature: "plans" }, call: () => plans.setPlanStatusAction(FAKE_ID, "paused") },
    // shops
    { name: "saveVendorProfileAction", gate: { roles: V }, call: () => vendor.saveVendorProfileAction({}, empty()) },
    { name: "saveProductAction", gate: { roles: V }, call: () => vendor.saveProductAction(undefined, {}, empty()) },
    { name: "vendorGiftAction", gate: { roles: V }, call: () => vendor.vendorGiftAction(FAKE_ID, "accepted") },
    { name: "uploadProofAction", gate: { roles: V }, call: () => vendor.uploadProofAction({}, empty()) },
    { name: "saveOfferingAction", gate: { roles: V, feature: "bookings" }, call: () => vendor.saveOfferingAction(undefined, {}, empty()) },
    { name: "vendorBookingAction", gate: { roles: V, feature: "bookings" }, call: () => vendor.vendorBookingAction(FAKE_ID, "accepted") },
    // admins
    { name: "setVendorStatusAction", gate: { roles: A }, call: () => adminActions.setVendorStatusAction(FAKE_ID, "suspended", "Policy test") },
    { name: "setUserStatusAction", gate: { roles: A }, call: () => adminActions.setUserStatusAction(FAKE_ID, "disabled") },
    { name: "signOutEverywhereAction", gate: { roles: A }, call: () => adminActions.signOutEverywhereAction(FAKE_ID) },
    { name: "adminGiftAction", gate: { roles: A }, call: () => adminActions.adminGiftAction(FAKE_ID, "cancelled", "Policy test") },
    // Not behind the bookings switch on purpose: support must always be able to refund existing bookings.
    { name: "adminBookingAction", gate: { roles: A }, call: () => adminActions.adminBookingAction(FAKE_ID, "cancelled", "Policy test") },
    // Not behind any switch either: a refund owed for a bill or booking must stay retryable after its feature is turned off.
    { name: "retryRefundAction", gate: { roles: A }, call: () => adminActions.retryRefundAction("gift", FAKE_ID, "refund_pending", "Policy test") },
    { name: "runPlansAction", gate: { roles: A }, call: () => adminActions.runPlansAction() },
    { name: "settleBillAction", gate: { roles: A, feature: "bills" }, call: () => adminActions.settleBillAction({}, empty()) },
    { name: "refundBillAction", gate: { roles: A, feature: "bills" }, call: () => adminActions.refundBillAction(FAKE_ID, "refunded", "Policy test") },
    // every signed-in role
    { name: "updateProfileAction", gate: { roles: "any" }, call: () => account.updateProfileAction({}, empty()) },
    { name: "changePasswordAction", gate: { roles: "any" }, call: () => account.changePasswordAction({}, empty()) },
    { name: "markAllNotificationsReadAction", gate: { roles: "any" }, call: () => account.markAllNotificationsReadAction() },
    { name: "endSessionAction", gate: { roles: "any" }, call: () => account.endSessionAction(FAKE_ID) },
    { name: "endOtherSessionsAction", gate: { roles: "any" }, call: () => account.endOtherSessionsAction() },
  ]
}

/** What the policy says should happen when `actor` calls an action with this gate. */
function expected(gate: Gate, actor: ActorName, featureOn: boolean): Outcome[] {
  // A switched-off feature refuses everyone; some actions check the switch before the user, some after.
  if (gate.feature && !featureOn) return actor === "anonymous" ? ["feature-off", "redirect:/login"] : ["feature-off", "redirect:/signout", `redirect:${home(actor)}`]
  if (actor === "anonymous") return ["redirect:/login"]
  if (actor === "disabledCustomer" || actor === "disabledAdmin") return ["redirect:/signout"]
  const role = ROLE_OF[actor]!
  if (gate.roles === "any" || gate.roles.includes(role)) return ["reached"]
  return [`redirect:${home(actor)}`]
}

function home(actor: ActorName) {
  return token.homeFor(ROLE_OF[actor] ?? "customer")
}

// ------------------------------------------------------------------ setup

before(async () => {
  server = await MongoMemoryServer.create()
  // The actions connect through lib/db, so point it at this test's database.
  process.env.MONGODB_URI = server.getUri("policy-tests")
  M = await import("./models")
  token = await import("./auth/token")
  sessions = await import("./services/sessions")
  ;({ resetEnvForTests } = await import("./env"))
  await (await import("./db")).connectDB()
  await (await import("./seed")).seedDemoData()

  const id = async (email: string) => (await M.User.findOne({ email }).lean())!._id.toString()
  userIds.customer = await id("arben@demo.test")
  userIds.vendor = await id("flora@demo.test")
  userIds.admin = await id("admin@demo.test")
  const { hashPassword } = await import("./auth/password")
  const passwordHash = await hashPassword("not-used-1234")
  for (const [actor, role] of [
    ["disabledCustomer", "customer"],
    ["disabledAdmin", "admin"],
  ] as const) {
    const u = await M.User.create({ firstName: "Disabled", lastName: role, email: `disabled-${role}@demo.test`, passwordHash, role, status: "disabled" })
    userIds[actor] = u._id.toString()
  }
  ACTIONS = await loadActions()
})

after(async () => {
  delete process.env.FEATURES
  await mongoose.disconnect()
  await server?.stop()
})

// ------------------------------------------------------------------ the matrix

for (const [label, features] of [
  ["every feature switched on", "all"],
  ["the gift-only pilot (no optional features)", ""],
] as const) {
  describe(`every action × every user, with ${label}`, () => {
    before(() => setFeatures(features))

    it("each action lets in exactly the roles the policy names, and refuses everyone else", async () => {
      const failures: string[] = []
      for (const action of ACTIONS) {
        for (const actor of ACTORS) {
          await signInAs(actor)
          const got = await outcomeOf(action.call)
          const want = expected(action.gate, actor, !action.gate.feature || features === "all")
          if (!want.includes(got)) failures.push(`${action.name} as ${actor}: got ${got}, expected ${want.join(" or ")}`)
        }
      }
      assert.deepEqual(failures, [])
    })
  })
}

it("the policy covers every exported server action", async () => {
  const modules = await Promise.all([
    import("../app/(app)/customer-actions"),
    import("../app/(app)/vendor/actions"),
    import("../app/(app)/admin/actions"),
    import("../app/(app)/wallet/actions"),
    import("../app/(app)/plans/actions"),
    import("../app/(app)/account-actions"),
  ])
  const exported = modules.flatMap((m) => Object.entries(m).filter(([, v]) => typeof v === "function").map(([k]) => k))
  const covered = new Set(ACTIONS.map((a) => a.name))
  assert.deepEqual(
    exported.filter((name) => !covered.has(name)),
    [],
    "add new server actions to the policy in lib/policy.itest.ts and docs/architecture/permission-policy.md",
  )
})

// ------------------------------------------------------------------ shop approval gates

describe("shops that aren't approved", () => {
  before(() => setFeatures("all"))

  it("a pending shop can save its profile but can't list anything", async () => {
    const pending = (await M.Vendor.findOne({ status: "pending" }).lean())!
    await signInAs({ id: pending.user.toString(), role: "vendor" })
    const vendor = await import("../app/(app)/vendor/actions")
    const form = new FormData()
    for (const [k, v] of Object.entries({ title: "Weekly visit", category: "cleaning", price: "25.00", active: "on" })) form.set(k, v)
    const result = await vendor.saveOfferingAction(undefined, {}, form)
    assert.match(result.error ?? "", /waiting for approval/)
    assert.equal(await M.Offering.countDocuments({ vendor: pending._id }), 0)
  })

  it("a suspended shop can't move its orders or add proof, and nothing changes", async () => {
    const flora = (await M.Vendor.findOne({ user: userIds.vendor }).lean())!
    const order = await M.GiftOrder.findOne({ vendor: flora._id, fulfilmentStatus: "pending_acceptance" }).lean()
    assert.ok(order, "the seed has an order waiting for Flora")
    await M.Vendor.updateOne({ _id: flora._id }, { $set: { status: "suspended" } })
    try {
      await signInAs("vendor")
      const vendor = await import("../app/(app)/vendor/actions")
      const moved = await vendor.vendorGiftAction(order._id.toString(), "accepted")
      assert.match(moved.error ?? "", /suspended/)
      const form = new FormData()
      form.set("kind", "gift")
      form.set("orderId", order._id.toString())
      form.set("photo", new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0])], "door.jpg"))
      const proof = await vendor.uploadProofAction({}, form)
      assert.match(proof.error ?? "", /suspended/)
      const after = (await M.GiftOrder.findById(order._id).lean())!
      assert.equal(after.fulfilmentStatus, "pending_acceptance")
      assert.equal(after.proofPhotos?.length ?? 0, 0)
    } finally {
      await M.Vendor.updateOne({ _id: flora._id }, { $set: { status: "approved" } })
    }
  })
})

// ------------------------------------------------------------------ role changes take effect at once

describe("the session is re-checked against the database", () => {
  before(() => setFeatures(""))

  it("a token still saying 'admin' gets nothing once the account is a customer", async () => {
    // Stale or forged role claims don't grant anything: requireUser uses the role stored in the database.
    await signInAs({ id: userIds.customer, role: "admin" })
    const adminActions = await import("../app/(app)/admin/actions")
    assert.equal(await outcomeOf(() => adminActions.setUserStatusAction(userIds.vendor, "disabled")), "redirect:/dashboard")
    assert.equal((await M.User.findById(userIds.vendor).lean())!.status, "active")
  })

  it("a token for a deleted account is treated like a disabled one", async () => {
    await signInAs({ id: FAKE_ID, role: "admin" })
    const adminActions = await import("../app/(app)/admin/actions")
    assert.equal(await outcomeOf(() => adminActions.runPlansAction()), "redirect:/signout")
  })
})

// ------------------------------------------------------------------ sessions end at once (DC-013)

describe("an ended session gets nothing", () => {
  before(() => setFeatures(""))

  it("signing out elsewhere, a password change or an admin ends a session on its next request", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    for (const end of [
      (sid: string) => sessions.endSession(sid, "signed_out"),
      () => sessions.endUserSessions(userIds.admin, "password_changed"),
      () => sessions.endUserSessions(userIds.admin, "signed_out_by_admin"),
    ]) {
      const sid = (await signInAs("admin"))!
      assert.equal(await outcomeOf(() => adminActions.runPlansAction()), "reached")
      await end(sid)
      assert.equal(await outcomeOf(() => adminActions.runPlansAction()), "redirect:/signout")
    }
  })

  it("changing the password ends every other session and keeps this one", async () => {
    const { hashPassword } = await import("./auth/password")
    const u = await M.User.create({ firstName: "Pass", lastName: "Changer", email: "pass-changer@demo.test", passwordHash: await hashPassword("old-password-123"), role: "customer" })
    const account = await import("../app/(app)/account-actions")
    const other = (await signInAs({ id: u._id.toString(), role: "customer" }))!
    const here = (await signInAs({ id: u._id.toString(), role: "customer" }))!
    const form = new FormData()
    form.set("currentPassword", "old-password-123")
    form.set("newPassword", "new-password-456")
    form.set("confirmPassword", "new-password-456")
    const result = await account.changePasswordAction({}, form)
    assert.equal(result.error, undefined)
    assert.match(result.message ?? "", /signed out on your other devices/)
    assert.equal(await sessions.isSessionOpen(here, u._id.toString()), true)
    assert.equal(await sessions.isSessionOpen(other, u._id.toString()), false)
  })

  it("a validly signed token naming a session that doesn't exist, or someone else's, gets nothing", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    sessionToken = await token.signSession({ sub: userIds.admin, sid: FAKE_ID, role: "admin", name: "Policy Test" })
    assert.equal(await outcomeOf(() => adminActions.runPlansAction()), "redirect:/signout")
    const customersSession = await sessions.startSession(userIds.customer, null)
    sessionToken = await token.signSession({ sub: userIds.admin, sid: customersSession, role: "admin", name: "Policy Test" })
    assert.equal(await outcomeOf(() => adminActions.runPlansAction()), "redirect:/signout")
  })
})
