import "server-only"
import { Types } from "mongoose"
import { Session, type Role, type SessionEndReason } from "../models"
import { AppError } from "./core"

/** How long a session lasts at most (matches the cookie). */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Admins sign in again each working day: their sessions reach every customer's data. */
export const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000
/** lastSeenAt is refreshed at most this often. */
const TOUCH_EVERY_MS = 5 * 60 * 1000

const isId = (value: string) => Types.ObjectId.isValid(value) && String(new Types.ObjectId(value)) === value

/** Records a sign-in. `mfa`: a two-step code was entered for it. `role`: whose, as an admin's ends sooner. */
export async function startSession(userId: string, userAgent: string | null, now = new Date(), { mfa = false, role }: { mfa?: boolean; role?: Role } = {}) {
  const session = await Session.create({
    user: userId,
    expiresAt: new Date(now.getTime() + (role === "admin" ? ADMIN_SESSION_TTL_MS : SESSION_TTL_MS)),
    lastSeenAt: now,
    userAgent: userAgent?.slice(0, 200) || undefined,
    ...(mfa ? { mfaVerifiedAt: now, stepUpAt: now } : {}),
  })
  return session._id.toString()
}

export type OpenSession = { mfaVerifiedAt: Date | null; stepUpAt: Date | null }

/** `sessionId` if it is an open session of `userId`, else null. Refreshes its lastSeenAt now and then. */
export async function getOpenSession(sessionId: string, userId: string, now = new Date()): Promise<OpenSession | null> {
  if (!isId(sessionId)) return null
  const session = await Session.findOne({ _id: sessionId, user: userId, revokedAt: null, expiresAt: { $gt: now } })
    .select("lastSeenAt mfaVerifiedAt stepUpAt")
    .lean()
  if (!session) return null
  if (now.getTime() - session.lastSeenAt.getTime() > TOUCH_EVERY_MS) {
    await Session.updateOne({ _id: sessionId, revokedAt: null }, { $set: { lastSeenAt: now } })
  }
  return { mfaVerifiedAt: session.mfaVerifiedAt ?? null, stepUpAt: session.stepUpAt ?? null }
}

export async function isSessionOpen(sessionId: string, userId: string, now = new Date()) {
  return (await getOpenSession(sessionId, userId, now)) !== null
}

/** A two-step code was just entered in this session: to confirm a sensitive action, or on turning it on. */
export async function recordCodeEntered(sessionId: string, now = new Date(), { mfa = false } = {}) {
  if (!isId(sessionId)) return
  await Session.updateOne({ _id: sessionId, revokedAt: null }, { $set: { stepUpAt: now, ...(mfa ? { mfaVerifiedAt: now } : {}) } })
}

/** Ends one session. Ending one that already ended changes nothing. */
export async function endSession(sessionId: string, reason: SessionEndReason, now = new Date()) {
  if (!isId(sessionId)) return
  await Session.updateOne({ _id: sessionId, revokedAt: null }, { $set: { revokedAt: now, revokedReason: reason } })
}

/** Ends a user's open sessions, except `keep` (the one making the request). Returns how many ended. */
export async function endUserSessions(userId: string, reason: SessionEndReason, { keep, now = new Date() }: { keep?: string; now?: Date } = {}) {
  const res = await Session.updateMany(
    { user: userId, revokedAt: null, expiresAt: { $gt: now }, ...(keep && isId(keep) ? { _id: { $ne: keep } } : {}) },
    { $set: { revokedAt: now, revokedReason: reason } },
  )
  return res.modifiedCount
}

/** A user ends one of their own sessions from Settings. Someone else's session id is "not found". */
export async function endOwnSession(userId: string, sessionId: string, now = new Date()) {
  if (!isId(sessionId)) throw new AppError("That session wasn't found.")
  const res = await Session.updateOne({ _id: sessionId, user: userId, revokedAt: null }, { $set: { revokedAt: now, revokedReason: "signed_out_elsewhere" } })
  if (res.matchedCount === 0) throw new AppError("That session wasn't found. It may have ended already.")
}

/** A user's open sessions, most recently used first. */
export async function openSessions(userId: string, now = new Date()) {
  const sessions = await Session.find({ user: userId, revokedAt: null, expiresAt: { $gt: now } }).sort({ lastSeenAt: -1 }).limit(50).lean()
  return sessions.map((s) => ({ id: s._id.toString(), userAgent: s.userAgent ?? null, startedAt: s.createdAt as Date, lastSeenAt: s.lastSeenAt }))
}
