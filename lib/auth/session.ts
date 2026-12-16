import "server-only"
import { cookies, headers } from "next/headers"
import { redirect } from "next/navigation"
import { cache } from "react"
import { connectDB } from "../db"
import { env } from "../env"
import { User, type Role } from "../models"
import { StepUpRequired } from "../services/core"
import { adminMfaRequired } from "../services/mfa"
import { endSession, getOpenSession, startSession } from "../services/sessions"
import { homeFor, SESSION_COOKIE, SESSION_MAX_AGE_SECONDS, signSession, verifySession } from "./token"

/** Signs the user in on this browser: records a session and sets the cookie that names it. */
export async function createSession(user: { _id: { toString(): string }; role: Role; firstName: string; lastName: string }, { mfa = false } = {}) {
  const sid = await startSession(user._id.toString(), (await headers()).get("user-agent"), new Date(), { mfa })
  const token = await signSession({ sub: user._id.toString(), sid, role: user.role, name: `${user.firstName} ${user.lastName}` })
  const jar = await cookies()
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: env().NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  })
}

/** Signs out this browser: ends its session, so the cookie can't be used again even if copied, and clears it. */
export async function destroySession() {
  const session = await getSession()
  if (session) await endSession(session.sid, "signed_out")
  const jar = await cookies()
  jar.delete(SESSION_COOKIE)
}

export const getSession = cache(async () => {
  const jar = await cookies()
  return verifySession(jar.get(SESSION_COOKIE)?.value)
})

export type CurrentUser = {
  id: string
  /** This browser's session, e.g. to keep it when signing out everywhere else. */
  sessionId: string
  /** Two-step sign-in is on for the account. */
  mfaEnabled: boolean
  /** A two-step code was entered for this session. */
  mfaVerified: boolean
  /** When a code was last entered in this session (for step-up). */
  stepUpAt: Date | null
  role: Role
  firstName: string
  lastName: string
  email: string
}

/**
 * The signed-in user, re-read from the database once per request so disabled accounts and
 * ended sessions (signed out elsewhere, password changed) lose access immediately.
 */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  const session = await getSession()
  if (!session) return null
  await connectDB()
  const user = await User.findById(session.sub).lean()
  if (!user || user.status !== "active") return null
  const open = await getOpenSession(session.sid, session.sub)
  if (!open) return null
  return {
    id: user._id.toString(),
    sessionId: session.sid,
    mfaEnabled: Boolean(user.mfa?.enabledAt),
    mfaVerified: Boolean(open.mfaVerifiedAt),
    stepUpAt: open.stepUpAt,
    role: user.role,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
  }
})

/** Use at the top of every protected page and server action. */
export async function requireUser(...roles: Role[]) {
  const user = await getCurrentUser()
  if (!user) redirect((await getSession()) ? "/signout" : "/login")
  if (roles.length > 0 && !roles.includes(user.role)) redirect(homeFor(user.role))
  // The admin area needs two-step sign-in, entered for this session (DC-013).
  if (roles.includes("admin") && user.role === "admin" && adminMfaRequired() && !(user.mfaEnabled && user.mfaVerified)) {
    redirect("/settings?mfa=required#security")
  }
  return user
}

/** How long after entering a code sensitive actions go through without another. */
export const STEP_UP_WINDOW_MS = 15 * 60 * 1000

/**
 * For actions that move money or change who can do what: with two-step sign-in on, a code
 * must have been entered in this session within STEP_UP_WINDOW_MS (at sign-in or at /confirm),
 * so a borrowed or stolen session alone can't do them.
 */
export function requireStepUp(user: CurrentUser, now = new Date()) {
  if (!user.mfaEnabled) return
  if (!user.stepUpAt || now.getTime() - user.stepUpAt.getTime() > STEP_UP_WINDOW_MS) throw new StepUpRequired()
}
