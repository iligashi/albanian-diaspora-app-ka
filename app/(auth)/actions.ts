"use server"

import { cookies } from "next/headers"
import { redirect } from "next/navigation"
import { parseForm, runAction, type ActionState } from "@/lib/actions"
import { hashPassword, verifyAgainstDummy, verifyPassword } from "@/lib/auth/password"
import { clientIp } from "@/lib/auth/client-ip"
import { safeRedirectPath } from "@/lib/auth/redirect"
import { createSession, destroySession, isKnownDevice } from "@/lib/auth/session"
import { homeFor, MFA_CHALLENGE_COOKIE, MFA_CHALLENGE_SECONDS, signMfaChallenge, verifyMfaChallenge } from "@/lib/auth/token"
import { env } from "@/lib/env"
import { isEnabled } from "@/lib/features"
import { User } from "@/lib/models"
import { enforceRateLimit, networkOf } from "@/lib/rate-limit"
import { AppError } from "@/lib/services/core"
import { spendMfaCode } from "@/lib/services/mfa"
import { loginSchema, mfaCodeSchema, registerSchema } from "@/lib/validation"

export async function login(_: ActionState, formData: FormData): Promise<ActionState> {
  let destination = "/"
  const result = await runAction(async () => {
    const input = parseForm(loginSchema, formData)
    const ip = networkOf(await clientIp())
    const tooMany = (minutes: number) => `Too many attempts. Try again in ${minutes} minutes.`
    // One account from one address, and one address trying many accounts (credential stuffing).
    await enforceRateLimit(`login:${ip}:${input.email}`, 8, 15 * 60 * 1000, tooMany)
    await enforceRateLimit(`login-ip:${ip}`, 40, 15 * 60 * 1000, tooMany)

    const user = await User.findOne({ email: input.email }).select("+passwordHash")
    // One account from many addresses. A browser its owner signed in on before isn't held to
    // it, so someone guessing can't lock the owner out. Unknown emails count the same.
    if (!user || !(await isKnownDevice(user._id.toString()))) await enforceRateLimit(`login-account:${input.email}`, 50, 60 * 60 * 1000, tooMany)
    const valid = user ? await verifyPassword(input.password, user.passwordHash) : await verifyAgainstDummy(input.password)
    if (!user || !valid) throw new AppError("That email and password don't match.")
    if (user.status !== "active") throw new AppError("This account has been disabled. Contact support.")

    const next = safeRedirectPath(formData.get("next"))
    if (user.mfa?.enabledAt) {
      // Password right; the session starts once a code from their app checks out too.
      const jar = await cookies()
      jar.set(MFA_CHALLENGE_COOKIE, await signMfaChallenge(user._id.toString()), {
        httpOnly: true,
        secure: env().NODE_ENV === "production",
        sameSite: "lax",
        path: "/login",
        maxAge: MFA_CHALLENGE_SECONDS,
      })
      destination = next ? `/login/verify?next=${encodeURIComponent(next)}` : "/login/verify"
      return
    }
    user.lastLoginAt = new Date()
    await user.save()
    await createSession(user)
    destination = next ?? homeFor(user.role)
  })
  if (result.ok) redirect(destination)
  return { ...result, values: { email: String(formData.get("email") ?? "") } }
}

/** The second step of signing in with two-step sign-in on: a code from the app, or a recovery code. */
export async function verifyLoginCode(_: ActionState, formData: FormData): Promise<ActionState> {
  let destination = "/"
  const result = await runAction(async () => {
    const jar = await cookies()
    const userId = await verifyMfaChallenge(jar.get(MFA_CHALLENGE_COOKIE)?.value)
    if (!userId) throw new AppError("This sign-in timed out. Sign in again.")
    const { code } = parseForm(mfaCodeSchema, formData)
    const user = await User.findById(userId)
    if (!user || user.status !== "active") throw new AppError("This account has been disabled. Contact support.")
    await spendMfaCode(userId, code)
    user.lastLoginAt = new Date()
    await user.save()
    await createSession(user, { mfa: true })
    jar.delete({ name: MFA_CHALLENGE_COOKIE, path: "/login" })
    destination = safeRedirectPath(formData.get("next")) ?? homeFor(user.role)
  })
  if (result.ok) redirect(destination)
  return result
}

export async function register(_: ActionState, formData: FormData): Promise<ActionState> {
  let destination = "/"
  const result = await runAction(async () => {
    const input = parseForm(registerSchema, formData)
    await enforceRateLimit(`register:${networkOf(await clientIp())}`, 5, 60 * 60 * 1000, () => "Too many sign-ups from this network. Try again later.")

    if (await User.exists({ email: input.email })) {
      throw new AppError("An account with this email already exists. Try signing in.")
    }
    // An invite code from a friend; both get wallet credit after the first payment.
    // Referral credit lives in wallets, so invites are ignored while wallets are off.
    const referrer =
      input.ref && input.accountType === "customer" && isEnabled("wallets")
        ? await User.findOne({ referralCode: input.ref.toUpperCase(), role: "customer", status: "active" }).select("_id").lean()
        : null
    const user = await User.create({
      referredBy: referrer?._id,
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email,
      country: input.country,
      role: input.accountType,
      passwordHash: await hashPassword(input.password),
    })
    await createSession(user)
    // Vendors go straight to business setup; their account stays pending until approved.
    destination = input.accountType === "vendor" ? "/vendor/profile" : "/family?welcome=1"
  })
  if (result.ok) redirect(destination)
  return result
}

export async function logout() {
  await destroySession()
  redirect("/login")
}
