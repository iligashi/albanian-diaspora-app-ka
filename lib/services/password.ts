import "server-only"
import { hashPassword, verifyPassword } from "../auth/password"
import { User } from "../models"
import { enforceRateLimit } from "../rate-limit"
import { AppError, notify } from "./core"
import { forgetWrongCodes } from "./mfa"
import { endUserSessions } from "./sessions"

/**
 * Checks the current password of someone already signed in, before a change to how they sign
 * in. Everything that asks for it shares one limit, so whoever holds a signed-in browser
 * can't guess the password from there.
 */
export async function confirmCurrentPassword(userId: string, password: string) {
  await enforceRateLimit(`password-change:${userId}`, 5, 15 * 60 * 1000, (minutes) => `Too many tries. Wait ${minutes} minutes and try again.`)
  const user = await User.findById(userId).select("+passwordHash").lean()
  if (!user || !(await verifyPassword(password, user.passwordHash))) throw new AppError("Your current password is incorrect.")
}

/** Changes the password and signs out every other browser. Returns how many were signed out. */
export async function changePassword(userId: string, sessionId: string, current: string, next: string) {
  await confirmCurrentPassword(userId, current)
  await User.updateOne({ _id: userId }, { $set: { passwordHash: await hashPassword(next) } })
  const ended = await endUserSessions(userId, "password_changed", { keep: sessionId })
  await forgetWrongCodes(userId)
  await notify(userId, "Your password was changed", "You've been signed out on your other devices. If this wasn't you, contact support.", "/settings#security")
  return ended
}
