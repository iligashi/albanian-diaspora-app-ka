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
import { after, afterEach, before, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import type { Feature } from "./domain/features"
import { base32Decode, hotp, totpStep } from "./auth/totp"
import type { Role } from "./models"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"

// ------------------------------------------------------------------ request stand-ins

let sessionToken: string | undefined
/** Other cookies the actions set, e.g. the two-step sign-in challenge. */
const otherCookies = new Map<string, string>()
const cookieName = (c: string | { name: string }) => (typeof c === "string" ? c : c.name)
const cookieJar = {
  get: (name: string) => {
    const value = name === "dc_session" ? sessionToken : otherCookies.get(name)
    return value ? { name, value } : undefined
  },
  set: (name: string, value: string) => {
    if (name === "dc_session") sessionToken = value
    else otherCookies.set(name, value)
  },
  delete: (c: string | { name: string }) => {
    if (cookieName(c) === "dc_session") sessionToken = undefined
    else otherCookies.delete(cookieName(c))
  },
}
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

/** "any": every signed-in role. "public": everyone, signed in or not. */
type Gate = { roles: Role[] | "any" | "public"; feature?: Feature }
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
  const help = await import("../app/help/actions")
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
    { name: "resetMfaAction", gate: { roles: A }, call: () => adminActions.resetMfaAction(FAKE_ID) },
    { name: "adminGiftAction", gate: { roles: A }, call: () => adminActions.adminGiftAction(FAKE_ID, "cancelled", "Policy test") },
    // Not behind the bookings switch on purpose: support must always be able to refund existing bookings.
    { name: "adminBookingAction", gate: { roles: A }, call: () => adminActions.adminBookingAction(FAKE_ID, "cancelled", "Policy test") },
    // Not behind any switch either: a refund owed for a bill or booking must stay retryable after its feature is turned off.
    { name: "retryRefundAction", gate: { roles: A }, call: () => adminActions.retryRefundAction("gift", FAKE_ID, "refund_pending", "Policy test") },
    { name: "runPlansAction", gate: { roles: A }, call: () => adminActions.runPlansAction() },
    { name: "assignGiftOrderAction", gate: { roles: A }, call: () => adminActions.assignGiftOrderAction(FAKE_ID, null, null) },
    { name: "assignSupportMessageAction", gate: { roles: A }, call: () => adminActions.assignSupportMessageAction(FAKE_ID, null, null) },
    { name: "markSupportMessageAnsweredAction", gate: { roles: A }, call: () => adminActions.markSupportMessageAnsweredAction(FAKE_ID) },
    { name: "reopenSupportMessageAction", gate: { roles: A }, call: () => adminActions.reopenSupportMessageAction(FAKE_ID) },
    { name: "markSupportMessageDoneAction", gate: { roles: A }, call: () => adminActions.markSupportMessageDoneAction(FAKE_ID) },
    { name: "resolveProblemAction", gate: { roles: A }, call: () => adminActions.resolveProblemAction(`payment:${FAKE_ID}`, "Policy test") },
    { name: "sendGiftToShopAction", gate: { roles: A }, call: () => adminActions.sendGiftToShopAction(FAKE_ID, "Policy test") },
    { name: "settleBillAction", gate: { roles: A, feature: "bills" }, call: () => adminActions.settleBillAction({}, empty()) },
    { name: "refundBillAction", gate: { roles: A, feature: "bills" }, call: () => adminActions.refundBillAction(FAKE_ID, "refunded", "Policy test") },
    // every signed-in role
    { name: "updateProfileAction", gate: { roles: "any" }, call: () => account.updateProfileAction({}, empty()) },
    { name: "changePasswordAction", gate: { roles: "any" }, call: () => account.changePasswordAction({}, empty()) },
    { name: "markAllNotificationsReadAction", gate: { roles: "any" }, call: () => account.markAllNotificationsReadAction() },
    { name: "endSessionAction", gate: { roles: "any" }, call: () => account.endSessionAction(FAKE_ID) },
    { name: "endOtherSessionsAction", gate: { roles: "any" }, call: () => account.endOtherSessionsAction() },
    { name: "beginMfaSetupAction", gate: { roles: "any" }, call: () => account.beginMfaSetupAction({}, empty()) },
    { name: "confirmMfaSetupAction", gate: { roles: "any" }, call: () => account.confirmMfaSetupAction({}, empty()) },
    { name: "regenerateRecoveryCodesAction", gate: { roles: "any" }, call: () => account.regenerateRecoveryCodesAction({}, empty()) },
    { name: "disableMfaAction", gate: { roles: "any" }, call: () => account.disableMfaAction({}, empty()) },
    { name: "confirmIdentityAction", gate: { roles: "any" }, call: () => account.confirmIdentityAction({}, empty()) },
    // everyone: the help page's contact form works signed out, for people who can't sign in
    { name: "sendSupportMessageAction", gate: { roles: "public" }, call: () => help.sendSupportMessageAction({}, empty()) },
  ]
}

/** What the policy says should happen when `actor` calls an action with this gate. */
function expected(gate: Gate, actor: ActorName, featureOn: boolean): Outcome[] {
  // A switched-off feature refuses everyone; some actions check the switch before the user, some after.
  if (gate.feature && !featureOn) return actor === "anonymous" ? ["feature-off", "redirect:/login"] : ["feature-off", "redirect:/signout", `redirect:${home(actor)}`]
  if (gate.roles === "public") return ["reached"]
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
    import("../app/help/actions"),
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

// ------------------------------------------------------------------ two-step sign-in (DC-013)

describe("two-step sign-in", () => {
  let mfa: typeof import("./services/mfa")
  const appCode = (secret: string, offset = 0) => hotp(base32Decode(secret), totpStep(new Date()) + offset)
  /** Where a call redirected to, or "none". */
  const redirectOf = async (call: () => Promise<unknown>) => {
    try {
      await call()
      return "none"
    } catch (error) {
      if (error instanceof NavigationSignal && error.digest.startsWith("NEXT_REDIRECT;")) return error.digest.slice("NEXT_REDIRECT;".length)
      throw error
    }
  }
  const inStaging = async (work: () => Promise<void>) => {
    process.env.APP_ENV = "staging"
    resetEnvForTests()
    try {
      await work()
    } finally {
      delete process.env.APP_ENV
      resetEnvForTests()
    }
  }
  /** A new admin with two-step sign-in on, signed in with a code; returns its secret and recovery codes. */
  async function mfaAdmin(email: string) {
    const u = await M.User.create({ firstName: "Mfa", lastName: "Admin", email, passwordHash: "x".repeat(60), role: "admin" })
    const id = u._id.toString()
    const sid = await sessions.startSession(id, null)
    const { secret } = await mfa.beginMfaSetup(id)
    const codes = await mfa.confirmMfaSetup(id, sid, appCode(secret), new Date())
    sessionToken = await token.signSession({ sub: id, sid, role: "admin", name: "Mfa Admin" })
    return { id, sid, secret, codes }
  }

  before(async () => {
    setFeatures("")
    mfa = await import("./services/mfa")
  })

  it("admins without it are sent to set it up, where it's required", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    await inStaging(async () => {
      await signInAs("admin")
      assert.equal(await redirectOf(() => adminActions.runPlansAction()), "/settings?mfa=required#security")
    })
    await signInAs("admin")
    assert.equal(await outcomeOf(() => adminActions.runPlansAction()), "reached", "not on a developer's machine")
  })

  it("an admin session signed in without a code is sent to set up too", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    const { id } = await mfaAdmin("mfa-admin-unverified@demo.test")
    const sid = await sessions.startSession(id, null)
    sessionToken = await token.signSession({ sub: id, sid, role: "admin", name: "Mfa Admin" })
    await inStaging(async () => {
      assert.equal(await redirectOf(() => adminActions.runPlansAction()), "/settings?mfa=required#security")
    })
  })

  it("sensitive admin actions need a code entered in the last 15 minutes", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    const account = await import("../app/(app)/account-actions")
    const { sid, codes } = await mfaAdmin("mfa-admin-stepup@demo.test")
    const target = await M.User.create({ firstName: "Step", lastName: "Target", email: "step-target@demo.test", passwordHash: "x".repeat(60), role: "customer" })
    await inStaging(async () => {
      // Just set up: the code counts.
      assert.equal((await adminActions.setUserStatusAction(target._id.toString(), "disabled")).ok, true)
      await M.Session.updateOne({ _id: sid }, { $set: { stepUpAt: new Date(Date.now() - 16 * 60_000) } })
      const refused = await adminActions.setUserStatusAction(target._id.toString(), "active")
      assert.equal(refused.stepUp, true)
      assert.equal((await M.User.findById(target._id).lean())!.status, "disabled", "nothing changed")
      assert.equal(await outcomeOf(() => adminActions.runPlansAction()), "reached", "everyday actions don't ask")

      const form = new FormData()
      form.set("code", codes[0])
      form.set("next", "/admin/users")
      assert.equal(await redirectOf(() => account.confirmIdentityAction({}, form)), "/admin/users")
      assert.equal((await adminActions.setUserStatusAction(target._id.toString(), "active")).ok, true)

      // Asked in place (components/shared/step-up.tsx): no redirect, so the page can run the action again.
      await M.Session.updateOne({ _id: sid }, { $set: { stepUpAt: new Date(Date.now() - 16 * 60_000) } })
      assert.equal((await adminActions.setUserStatusAction(target._id.toString(), "disabled")).stepUp, true)
      const inPlace = new FormData()
      inPlace.set("code", codes[1])
      inPlace.set("stay", "1")
      assert.equal((await account.confirmIdentityAction({}, inPlace)).ok, true)
      assert.equal((await adminActions.setUserStatusAction(target._id.toString(), "disabled")).ok, true, "the retry goes through")
      const wrong = new FormData()
      wrong.set("code", "000000")
      wrong.set("stay", "1")
      assert.ok((await account.confirmIdentityAction({}, wrong)).error, "a wrong code is refused in place too")
    })
  })

  it("every sensitive admin action asks", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    const { sid } = await mfaAdmin("mfa-admin-all@demo.test")
    await M.Session.updateOne({ _id: sid }, { $set: { stepUpAt: null } })
    await inStaging(async () => {
      setFeatures("all")
      process.env.APP_ENV = "staging"
      resetEnvForTests()
      const calls: Array<[string, () => Promise<{ stepUp?: boolean }>]> = [
        ["settleBillAction", () => adminActions.settleBillAction({}, new FormData())],
        ["refundBillAction", () => adminActions.refundBillAction(FAKE_ID, "refunded", "Policy test")],
        ["setVendorStatusAction", () => adminActions.setVendorStatusAction(FAKE_ID, "suspended", "Policy test")],
        ["adminGiftAction", () => adminActions.adminGiftAction(FAKE_ID, "cancelled", "Policy test")],
        ["adminBookingAction", () => adminActions.adminBookingAction(FAKE_ID, "cancelled", "Policy test")],
        ["retryRefundAction", () => adminActions.retryRefundAction("gift", FAKE_ID, "refund_pending", "Policy test")],
        ["setUserStatusAction", () => adminActions.setUserStatusAction(FAKE_ID, "disabled")],
        ["signOutEverywhereAction", () => adminActions.signOutEverywhereAction(FAKE_ID)],
        ["resetMfaAction", () => adminActions.resetMfaAction(FAKE_ID)],
        ["runPlansAction", () => adminActions.runPlansAction()],
        ["assignGiftOrderAction", () => adminActions.assignGiftOrderAction(FAKE_ID, null, null)],
        ["assignSupportMessageAction", () => adminActions.assignSupportMessageAction(FAKE_ID, null, null)],
        ["markSupportMessageAnsweredAction", () => adminActions.markSupportMessageAnsweredAction(FAKE_ID)],
        ["reopenSupportMessageAction", () => adminActions.reopenSupportMessageAction(FAKE_ID)],
        ["markSupportMessageDoneAction", () => adminActions.markSupportMessageDoneAction(FAKE_ID)],
        ["resolveProblemAction", () => adminActions.resolveProblemAction(`payment:${FAKE_ID}`, "Policy test")],
        ["sendGiftToShopAction", () => adminActions.sendGiftToShopAction(FAKE_ID, "Policy test")],
      ]
      // Every action the admin module exports is in the list, so a new one can't skip the code.
      assert.deepEqual(Object.keys(adminActions).sort(), calls.map(([name]) => name).sort())
      const from = (await M.AuditEvent.findOne().sort({ seq: -1 }).lean())?.seq ?? 0
      for (const [name, call] of calls) assert.equal((await call()).stepUp, true, name)
      // …and none of them got as far as doing anything.
      assert.deepEqual(await M.AuditEvent.distinct("outcome", { seq: { $gt: from } }), ["denied", "requested"])
      setFeatures("")
    })
  })

  it("signing in asks for a code after the password, and only a right code starts a session", async () => {
    const auth = await import("../app/(auth)/actions")
    const { hashPassword } = await import("./auth/password")
    const u = await M.User.create({ firstName: "Two", lastName: "Step", email: "two-step@demo.test", passwordHash: await hashPassword("right-password-1"), role: "customer" })
    const id = u._id.toString()
    const setupSid = await sessions.startSession(id, null)
    const { secret } = await mfa.beginMfaSetup(id)
    await mfa.confirmMfaSetup(id, setupSid, appCode(secret), new Date())
    sessionToken = undefined
    otherCookies.clear()

    const login = new FormData()
    login.set("email", "two-step@demo.test")
    login.set("password", "right-password-1")
    login.set("next", "/activity")
    assert.equal(await redirectOf(() => auth.login({}, login)), "/login/verify?next=%2Factivity")
    assert.equal(sessionToken, undefined, "no session yet")
    assert.ok(otherCookies.get("dc_mfa"), "a challenge waits for the code")

    const wrong = new FormData()
    wrong.set("code", "000000")
    assert.match((await auth.verifyLoginCode({}, wrong)).error ?? "", /didn't work/)
    assert.equal(sessionToken, undefined)

    const right = new FormData()
    right.set("code", appCode(secret, 1))
    right.set("next", "/activity")
    assert.equal(await redirectOf(() => auth.verifyLoginCode({}, right)), "/activity")
    const session = await token.verifySession(sessionToken)
    assert.equal(session?.sub, id)
    assert.ok((await sessions.getOpenSession(session!.sid, id))?.mfaVerifiedAt, "the session is marked verified")
    assert.equal(otherCookies.get("dc_mfa"), undefined, "the challenge is used up")
  })

  it("the code step needs the challenge from the password step", async () => {
    const auth = await import("../app/(auth)/actions")
    sessionToken = undefined
    otherCookies.clear()
    const form = new FormData()
    form.set("code", "123456")
    assert.match((await auth.verifyLoginCode({}, form)).error ?? "", /timed out/)
    // A session cookie is not a challenge.
    await signInAs("customer")
    otherCookies.set("dc_mfa", sessionToken!)
    assert.match((await auth.verifyLoginCode({}, form)).error ?? "", /timed out/)
  })
})

// ------------------------------------------------------------------ audit log (DC-013)

describe("admin changes leave an audit trail", () => {
  before(() => setFeatures(""))

  it("a change is recorded as requested, then succeeded, by that admin", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    const target = await M.User.create({ firstName: "Audit", lastName: "Target", email: "audit-target@demo.test", passwordHash: "x".repeat(60), role: "customer" })
    await signInAs("admin")
    const admin = (await M.User.findOne({ role: "admin" }).sort({ createdAt: 1 }).lean())!
    const from = (await M.AuditEvent.findOne().sort({ seq: -1 }).lean())?.seq ?? 0
    assert.equal((await adminActions.setUserStatusAction(target._id.toString(), "disabled")).ok, true)
    const trail = await M.AuditEvent.find({ seq: { $gt: from } }).sort({ seq: 1 }).lean()
    assert.deepEqual(
      trail.map((e) => [e.action, e.outcome, e.target.id, e.actor.id.toString(), e.actor.ip]),
      [
        ["user.set_status", "requested", target._id.toString(), admin._id.toString(), "203.0.113.7"],
        ["user.set_status", "succeeded", target._id.toString(), admin._id.toString(), "203.0.113.7"],
      ],
    )
    assert.deepEqual(trail[0].details, { to: "disabled" })
  })

  it("a refusal for want of a fresh code is recorded, and nothing changes", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    const target = await M.User.create({ firstName: "Audit", lastName: "Denied", email: "audit-denied@demo.test", passwordHash: "x".repeat(60), role: "customer" })
    const u = await M.User.create({ firstName: "Stale", lastName: "Admin", email: "audit-stale-admin@demo.test", passwordHash: "x".repeat(60), role: "admin" })
    const sid = await sessions.startSession(u._id.toString(), null)
    const mfa = await import("./services/mfa")
    const { secret } = await mfa.beginMfaSetup(u._id.toString())
    await mfa.confirmMfaSetup(u._id.toString(), sid, hotp(base32Decode(secret), totpStep(new Date())), new Date())
    await M.Session.updateOne({ _id: sid }, { $set: { stepUpAt: null } })
    sessionToken = await token.signSession({ sub: u._id.toString(), sid, role: "admin", name: "Stale Admin" })
    const from = (await M.AuditEvent.findOne().sort({ seq: -1 }).lean())?.seq ?? 0
    assert.equal((await adminActions.setUserStatusAction(target._id.toString(), "disabled")).stepUp, true)
    const trail = await M.AuditEvent.find({ seq: { $gt: from } }).sort({ seq: 1 }).lean()
    assert.deepEqual(
      trail.map((e) => e.outcome),
      ["requested", "denied"],
    )
    assert.equal((await M.User.findById(target._id).lean())!.status, "active")
  })

  it("a refund retry is recorded against the kind of order it's for", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    await signInAs("admin")
    for (const kind of ["bill", "gift", "booking"] as const) {
      const from = (await M.AuditEvent.findOne().sort({ seq: -1 }).lean())?.seq ?? 0
      await adminActions.retryRefundAction(kind, FAKE_ID, "refund_pending", "Audit target test")
      const requested = await M.AuditEvent.findOne({ seq: { $gt: from }, action: "refund.retry", outcome: "requested" }).lean()
      assert.deepEqual(requested?.target, { kind, id: FAKE_ID }, kind)
    }
    // Anything else is refused before it's recorded as a retry of something it isn't.
    const count = await M.AuditEvent.countDocuments()
    assert.ok((await adminActions.retryRefundAction("wallet", FAKE_ID, "refund_pending", "Audit target test")).error)
    assert.equal(await M.AuditEvent.countDocuments(), count)
  })

  it("someone who isn't an admin is turned away before anything is recorded", async () => {
    const adminActions = await import("../app/(app)/admin/actions")
    const count = await M.AuditEvent.countDocuments()
    for (const actor of ["customer", "vendor"] as const) {
      await signInAs(actor)
      assert.match(await outcomeOf(() => adminActions.setUserStatusAction(FAKE_ID, "disabled")), /^redirect:/)
    }
    assert.equal(await M.AuditEvent.countDocuments(), count)
  })

  it("the whole chain still checks out after every test above", async () => {
    const audit = await import("./services/audit")
    const check = await audit.verifyAuditChain()
    assert.equal(check.ok, true, JSON.stringify(check))
    assert.ok(check.entries > 0)
  })
})

describe("admins opening customers' personal data are recorded", () => {
  const viewer = { id: FAKE_ID, role: "admin" as const, firstName: "View", lastName: "Er" }
  const since = async () => (await M.AuditEvent.findOne().sort({ seq: -1 }).lean())?.seq ?? 0

  it("the users list, with whom a search found but not its text", async () => {
    const { findUsers } = await import("./services/admin")
    const from = await since()
    const { users } = await findUsers(viewer, "customer", "  arben ", "203.0.113.9")
    assert.equal(users.length, 1)
    const viewed = await M.AuditEvent.find({ seq: { $gt: from } }).lean()
    assert.deepEqual(
      viewed.map((e) => [e.action, e.outcome, e.details, e.actor.ip]),
      [["users.list", "viewed", { role: "customer", shown: 1, searched: true, found: [users[0]._id.toString()] }, "203.0.113.9"]],
    )
  })

  it("a gift order, which shows the customer's and recipient's contact details", async () => {
    const { viewGiftOrder } = await import("./services/admin-orders")
    const order = (await M.GiftOrder.findOne().lean())!
    const from = await since()
    assert.ok(await viewGiftOrder(viewer, order._id.toString()))
    assert.equal(await viewGiftOrder(viewer, FAKE_ID), null)
    const viewed = await M.AuditEvent.find({ seq: { $gt: from } }).lean()
    assert.deepEqual(
      viewed.map((e) => [e.action, e.target.id]),
      [["gift.view", order._id.toString()]],
      "a missing order isn't recorded as seen",
    )
  })

  it("a booking, which shows them too", async () => {
    const { viewBooking } = await import("./services/admin-orders")
    const booking = (await M.Booking.findOne().lean())!
    const from = await since()
    const seen = (await viewBooking(viewer, booking._id.toString()))!
    assert.equal(seen.order.reference, booking.reference)
    assert.ok(seen.customer && seen.vendor)
    assert.ok(seen.transactions.length > 0 && seen.transactions.every((t) => t.subjectId!.equals(booking._id)))
    for (const missing of [FAKE_ID, "not-an-id"]) assert.equal(await viewBooking(viewer, missing), null)
    const viewed = await M.AuditEvent.find({ seq: { $gt: from } }).lean()
    assert.deepEqual(viewed.map((e) => [e.action, e.target.kind, e.target.id]), [["booking.view", "booking", booking._id.toString()]])
  })
})

// ------------------------------------------------------------------ rate limits (DC-013)

describe("rate limits shared through the database", () => {
  afterEach(async () => {
    await M.RateLimit.deleteMany({})
  })

  it("one address trying many accounts is stopped, before any password is checked", async () => {
    const auth = await import("../app/(auth)/actions")
    const { rateLimit } = await import("./rate-limit")
    // 40 earlier attempts from this address, on any server.
    for (let i = 0; i < 40; i++) await rateLimit("login-ip:203.0.113.7", 40, 15 * 60_000)
    sessionToken = undefined
    const form = new FormData()
    form.set("email", "arben@demo.test")
    form.set("password", "demo-pass-2026")
    assert.match((await auth.login({}, form)).error ?? "", /Too many attempts/)
    assert.equal(sessionToken, undefined, "not signed in, even with the right password")
  })

  it("one account tried from many addresses is stopped, but not on a browser its owner used before", async () => {
    const auth = await import("../app/(auth)/actions")
    const { rateLimit } = await import("./rate-limit")
    const form = (email: string) => {
      const f = new FormData()
      f.set("email", email)
      f.set("password", "demo-pass-2026")
      return f
    }
    const exhaust = async (email: string) => {
      for (let i = 0; i < 50; i++) await rateLimit(`login-account:${email}`, 50, 60 * 60_000)
    }
    const signIn = async (email: string) => {
      sessionToken = undefined
      const outcome = await outcomeOf(() => auth.login({}, form(email)))
      return { outcome, signedIn: sessionToken !== undefined }
    }
    otherCookies.clear()
    await exhaust("arben@demo.test")
    assert.equal((await signIn("arben@demo.test")).signedIn, false, "right password, unknown browser")
    await exhaust("nobody@demo.test")
    assert.match((await auth.login({}, form("nobody@demo.test"))).error ?? "", /Too many attempts/, "an unknown email answers the same")

    await M.RateLimit.deleteMany({})
    assert.equal((await signIn("arben@demo.test")).signedIn, true)
    await exhaust("arben@demo.test")
    assert.equal((await signIn("arben@demo.test")).signedIn, true, "the owner's browser is spared")
    // Another account's browser, and a cookie signed for something else, aren't.
    otherCookies.set("dc_device", await token.signDevice(userIds.vendor))
    assert.equal((await signIn("arben@demo.test")).signedIn, false)
    otherCookies.set("dc_device", await token.signMfaChallenge(userIds.customer))
    assert.equal((await signIn("arben@demo.test")).signedIn, false)
    // Nor does it stand in for a session or a two-step challenge.
    const device = await token.signDevice(userIds.customer)
    assert.equal(await token.verifySession(device), null)
    assert.equal(await token.verifyMfaChallenge(device), null)
    otherCookies.clear()
  })

  it("setting up two-step sign-in needs the password, under the same limit", async () => {
    const account = await import("../app/(app)/account-actions")
    await signInAs("customer")
    const form = (password: string) => {
      const f = new FormData()
      f.set("currentPassword", password)
      return f
    }
    assert.ok((await account.beginMfaSetupAction({}, new FormData())).fieldErrors?.currentPassword)
    for (let i = 0; i < 4; i++) {
      const refused = await account.beginMfaSetupAction({}, form(`wrong-guess-${i}`))
      assert.match(refused.error ?? "", /incorrect/)
      assert.ok(!("secret" in refused), "no secret is given out")
    }
    const begun = await account.beginMfaSetupAction({}, form("demo-pass-2026"))
    assert.ok("secret" in begun && begun.secret)
    assert.match((await account.beginMfaSetupAction({}, form("demo-pass-2026"))).error ?? "", /Too many tries/)
  })

  it("guessing the current password in Settings is limited", async () => {
    const account = await import("../app/(app)/account-actions")
    await signInAs("customer")
    const form = (current: string) => {
      const f = new FormData()
      f.set("currentPassword", current)
      f.set("newPassword", "a-new-password-2027")
      f.set("confirmPassword", "a-new-password-2027")
      return f
    }
    for (let i = 0; i < 5; i++) assert.match((await account.changePasswordAction({}, form(`wrong-guess-${i}`))).error ?? "", /incorrect/)
    assert.match((await account.changePasswordAction({}, form("demo-pass-2026"))).error ?? "", /Too many tries/)
  })
})

// ------------------------------------------------------------------ structured logs (DC-014)

describe("an unexpected error in an action", () => {
  it("shows a reference, and every log line of that action carries the same one", async () => {
    const { runAction } = await import("./actions")
    const { log } = await import("./log")
    const written: Record<string, unknown>[] = []
    // Node may print its own warnings through console too; only our lines are JSON.
    const capture = (text: string) => void (String(text).startsWith("{") && written.push(JSON.parse(text) as Record<string, unknown>))
    const mocks = [mock.method(console, "info", capture), mock.method(console, "error", capture)]
    try {
      const result = await runAction(async () => {
        log.info("test", "working on it")
        throw new Error("lost connection to mongodb://app:hunter2@cluster0")
      })
      assert.match(result.error ?? "", /^Something went wrong on our side\. .*reference: [2-9a-z]{10}$/)
      assert.ok(result.ref && result.error?.endsWith(result.ref))
      assert.deepEqual(
        written.map((l) => [l.scope, l.msg, l.ref]),
        [
          ["test", "working on it", result.ref],
          ["action", "unexpected error", result.ref],
        ],
      )
      assert.ok(!JSON.stringify(written).includes("hunter2"), "no secrets in the log")
      assert.ok(!result.error?.includes("mongodb"), "nor in what the person sees")
    } finally {
      // Only these: restoreAll would also undo the file's module mocks.
      for (const m of mocks) m.mock.restore()
    }
  })

  it("expected errors don't get a reference or a log line", async () => {
    const { runAction } = await import("./actions")
    const { AppError } = await import("./services/core")
    const errors = mock.method(console, "error", () => undefined)
    try {
      const result = await runAction(async () => {
        throw new AppError("That order can't be cancelled now.")
      })
      assert.deepEqual(result, { error: "That order can't be cancelled now." })
      assert.equal(errors.mock.callCount(), 0)
    } finally {
      errors.mock.restore()
    }
  })
})
