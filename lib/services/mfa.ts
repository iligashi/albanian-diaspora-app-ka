import "server-only"
import { decryptSecret, encryptSecret, hashRecoveryCode, newRecoveryCodes, recoveryCodeCandidates } from "../auth/mfa-crypto"
import { qrPath } from "../auth/qr"
import { matchTotp, newTotpSecret, otpauthUri } from "../auth/totp"
import { env } from "../env"
import { User } from "../models"
import { clearLimit, forgiveAttempt, rateLimit } from "../rate-limit"
import { AppError, notify, notifyAdmins } from "./core"
import { endUserSessions, recordCodeEntered } from "./sessions"

/**
 * Two-step sign-in with an authenticator app (DC-013): setting it up, checking codes, recovery
 * codes and turning it off. Admins must have it everywhere but on a developer's machine.
 */

const ISSUER = "DiasporaConnect"
/** A setup not confirmed within this long has to start again. */
const SETUP_EXPIRES_MS = 30 * 60 * 1000
/** Codes tried per person before they wait. Ten guesses at a 6-digit code are a 1-in-30,000 chance. */
const ATTEMPTS = 10
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000
/**
 * Wrong codes per person per day. The limit above starts afresh every 15 minutes, which adds
 * up for someone who knows the password and keeps guessing: with this, a year of it has about
 * a 1-in-20 chance, and the account's owner is told on the first day.
 */
const WRONG_PER_DAY = 50
const DAY_MS = 24 * 60 * 60 * 1000

/** Whether admins must use two-step sign-in here: everywhere but local development. */
export function adminMfaRequired() {
  return env().APP_ENV !== "development"
}

export async function mfaStatus(userId: string) {
  const user = await User.findById(userId).select("+mfa.recoveryCodes mfa.enabledAt mfa.pendingAt").lean()
  return {
    enabled: Boolean(user?.mfa?.enabledAt),
    enabledAt: user?.mfa?.enabledAt ?? null,
    recoveryCodesLeft: user?.mfa?.recoveryCodes?.length ?? 0,
  }
}

/** Starts setting up: a new secret for the person to add to their app. Nothing changes until they confirm a code. */
export async function beginMfaSetup(userId: string, now = new Date()) {
  const user = await User.findById(userId).select("email mfa.enabledAt").lean()
  if (!user) throw new AppError("Account not found.")
  if (user.mfa?.enabledAt) throw new AppError("Two-step sign-in is already on.")
  const secret = newTotpSecret()
  await User.updateOne({ _id: userId, "mfa.enabledAt": null }, { $set: { "mfa.pendingSecret": encryptSecret(secret), "mfa.pendingAt": now } })
  const uri = otpauthUri(ISSUER, user.email, secret)
  return { secret, uri, qr: qrPath(uri) }
}

/**
 * Finishes setting up with a code from the app. Returns the recovery codes, shown once. Every
 * other session ends (they signed in without a code), and this one counts as verified.
 */
export async function confirmMfaSetup(userId: string, sessionId: string, code: string, now = new Date()) {
  await limitAttempts(userId, now)
  const user = await User.findById(userId).select("+mfa.pendingSecret mfa.pendingAt mfa.enabledAt").lean()
  if (!user) throw new AppError("Account not found.")
  if (user.mfa?.enabledAt) throw new AppError("Two-step sign-in is already on.")
  const pending = user.mfa?.pendingSecret
  if (!pending || !user.mfa?.pendingAt || now.getTime() - user.mfa.pendingAt.getTime() > SETUP_EXPIRES_MS) {
    throw new AppError("This setup has expired. Start again.")
  }
  const step = matchTotp(decryptSecret(pending), cleanCode(code), now)
  if (step === null) throw new AppError("That code didn't match. Check the time on your phone is right, and enter the newest code.")

  const codes = newRecoveryCodes()
  const res = await User.updateOne(
    { _id: userId, "mfa.enabledAt": null, "mfa.pendingSecret": pending },
    {
      $set: { "mfa.enabledAt": now, "mfa.secret": pending, "mfa.lastStep": step, "mfa.recoveryCodes": codes.map((c) => hashRecoveryCode(c)) },
      $unset: { "mfa.pendingSecret": "", "mfa.pendingAt": "" },
    },
  )
  if (res.modifiedCount === 0) throw new AppError("This setup changed in another window. Start again.")
  await endUserSessions(userId, "mfa_changed", { keep: sessionId, now })
  await recordCodeEntered(sessionId, now, { mfa: true })
  await notify(userId, "Two-step sign-in was turned on", `Signing in now also asks for a code from your app. ${NOT_YOU}`, "/settings#security")
  return codes
}

/**
 * Checks a code from the app or a recovery code, and uses it up: an app code can't be used
 * again, nor can an older one; a recovery code is removed. Throws on a wrong code, and once
 * too many were wrong.
 */
export async function spendMfaCode(userId: string, code: string, now = new Date()): Promise<"app" | "recovery"> {
  await limitAttempts(userId, now)
  await limitWrongPerDay(userId, now)
  const user = await User.findById(userId).select("+mfa.secret +mfa.lastStep mfa.enabledAt").lean()
  if (!user?.mfa?.enabledAt || !user.mfa.secret) throw new AppError("Two-step sign-in isn't on for this account.")
  const typed = cleanCode(code)

  if (/^\d{6}$/.test(typed)) {
    const lastStep = user.mfa.lastStep ?? -1
    const step = matchTotp(decryptSecret(user.mfa.secret), typed, now, lastStep)
    // Conditional on the step still being newer, so the same code can't pass twice at once.
    const used = step !== null && (await User.updateOne({ _id: userId, "mfa.lastStep": { $lt: step } }, { $set: { "mfa.lastStep": step } })).modifiedCount === 1
    if (used) {
      await forgiveAttempt(wrongKey(userId), now)
      return "app"
    }
  } else {
    const candidates = recoveryCodeCandidates(typed)
    const res = await User.updateOne({ _id: userId, "mfa.recoveryCodes": { $in: candidates } }, { $pull: { "mfa.recoveryCodes": { $in: candidates } } })
    if (res.modifiedCount === 1) {
      await forgiveAttempt(wrongKey(userId), now)
      const left = (await mfaStatus(userId)).recoveryCodesLeft
      await notify(
        userId,
        "A recovery code was used",
        `Someone signed in or confirmed an action with one of your recovery codes. ${left} left. If it wasn't you, change your password now and sign out everywhere else in Settings.`,
        "/settings#security",
      )
      return "recovery"
    }
  }
  throw new AppError("That code didn't work. Enter the newest code from your app, or one of your recovery codes.")
}

/** A code was entered to confirm a sensitive action: the session may do them for a while (lib/auth/session.ts). */
export async function confirmIdentity(userId: string, sessionId: string, code: string, now = new Date()) {
  await spendMfaCode(userId, code, now)
  await recordCodeEntered(sessionId, now)
}

/** New recovery codes replace the old ones. Takes a code, so a borrowed session alone can't. */
export async function regenerateRecoveryCodes(userId: string, sessionId: string, code: string, now = new Date()) {
  await spendMfaCode(userId, code, now)
  const codes = newRecoveryCodes()
  await User.updateOne({ _id: userId }, { $set: { "mfa.recoveryCodes": codes.map((c) => hashRecoveryCode(c)) } })
  await recordCodeEntered(sessionId, now)
  await notify(userId, "New recovery codes were made", `Your old recovery codes no longer work. ${NOT_YOU}`, "/settings#security")
  return codes
}

/** Turns two-step sign-in off, with a code. Admins can't while it's required. */
export async function disableMfa(userId: string, code: string, now = new Date()) {
  const user = await User.findById(userId).select("role").lean()
  if (!user) throw new AppError("Account not found.")
  if (user.role === "admin" && adminMfaRequired()) throw new AppError("Admins must keep two-step sign-in on. If you lost your phone, sign in with a recovery code, or ask another admin to reset it.")
  await spendMfaCode(userId, code, now)
  await User.updateOne({ _id: userId }, { $unset: { mfa: "" } })
  await notify(userId, "Two-step sign-in was turned off", `Signing in now only needs your password. ${NOT_YOU}`, "/settings#security")
}

/**
 * An admin turns off someone's two-step sign-in, for a lost phone with no recovery codes left.
 * Ends all their sessions; they sign in with their password and set it up again (admins must).
 * Not for your own account: someone else has to check it's really you.
 */
export async function resetMfa(adminId: string, userId: string, now = new Date()) {
  if (adminId === userId) throw new AppError("Another admin has to reset your two-step sign-in.")
  const target = await User.findOneAndUpdate({ _id: userId, "mfa.enabledAt": { $ne: null } }, { $unset: { mfa: "" } }).select("role firstName lastName").lean()
  if (!target) {
    if (!(await User.exists({ _id: userId }))) throw new AppError("User not found.")
    throw new AppError("Two-step sign-in isn't on for this account.")
  }
  await endUserSessions(userId, "mfa_changed", { now })
  await notify(userId, "Two-step sign-in was reset", "Support turned off two-step sign-in on your account. Set it up again in Settings. If you didn't ask for this, contact support.", "/settings#security")
  await forgetWrongCodes(userId)
  // Until they set it up again, that admin's password alone opens the way in: every admin should know.
  if (target.role === "admin") {
    await notifyAdmins("An admin's two-step sign-in was reset", `${target.firstName} ${target.lastName} has to set it up again before using the admin area. If you didn't expect this, check with them by phone and disable the account.`, `admin-mfa-reset:${userId}:${now.getTime()}`, "/admin/audit")
  }
}

const NOT_YOU = "If this wasn't you, change your password and sign out everywhere else in Settings."

const cleanCode = (code: string) => code.replace(/\s/g, "").slice(0, 20)

const wrongKey = (userId: string) => `mfa-day:${userId}`

/**
 * Clears the day's wrong codes once whoever entered them can't go on (the password changed, or
 * an admin reset two-step sign-in), so they can't keep the owner out for the rest of the day.
 */
export const forgetWrongCodes = (userId: string) => clearLimit(wrongKey(userId))

async function limitAttempts(userId: string, now: Date) {
  const { ok, retryAfterSeconds } = await rateLimit(`mfa:${userId}`, ATTEMPTS, ATTEMPT_WINDOW_MS, now)
  if (ok) return
  await warnOfGuessing(userId, now)
  throw new AppError(`Too many codes tried. Wait ${Math.ceil(retryAfterSeconds / 60)} minutes and try again.`)
}

/** Counted before the code is checked, so tries at the same moment can't slip past, and forgiven if it's right. */
async function limitWrongPerDay(userId: string, now: Date) {
  const { ok, retryAfterSeconds } = await rateLimit(wrongKey(userId), WRONG_PER_DAY, DAY_MS, now)
  if (ok) return
  await warnOfGuessing(userId, now)
  throw new AppError(`Too many wrong codes today. Try again in ${Math.ceil(retryAfterSeconds / 3600)} hours. Changing your password in Settings also lets you try again.`)
}

/** Getting as far as a code takes the password or a signed-in browser, so many wrong ones are worth a warning. Once a day. */
async function warnOfGuessing(userId: string, now: Date) {
  await notify(
    userId,
    "Many two-step codes were tried",
    "Someone who has your password, or a device you're signed in on, tried too many codes. If it wasn't you, change your password now and sign out everywhere else in Settings.",
    "/settings#security",
    `mfa-guessing:${userId}:${now.toISOString().slice(0, 10)}`,
  )
}
