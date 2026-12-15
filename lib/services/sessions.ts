import "server-only"
import { Types } from "mongoose"
import { Session, type SessionEndReason } from "../models"
import { AppError } from "./core"

/** How long a session lasts (matches the cookie). */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** lastSeenAt is refreshed at most this often. */
const TOUCH_EVERY_MS = 5 * 60 * 1000

const isId = (value: string) => Types.ObjectId.isValid(value) && String(new Types.ObjectId(value)) === value

export async function startSession(userId: string, userAgent: string | null, now = new Date()) {
  const session = await Session.create({
    user: userId,
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
    lastSeenAt: now,
    userAgent: userAgent?.slice(0, 200) || undefined,
  })
  return session._id.toString()
}

/** Whether `sessionId` is an open session of `userId`. Refreshes its lastSeenAt now and then. */
export async function isSessionOpen(sessionId: string, userId: string, now = new Date()) {
  if (!isId(sessionId)) return false
  const session = await Session.findOne({ _id: sessionId, user: userId, revokedAt: null, expiresAt: { $gt: now } }).select("lastSeenAt").lean()
  if (!session) return false
  if (now.getTime() - session.lastSeenAt.getTime() > TOUCH_EVERY_MS) {
    await Session.updateOne({ _id: sessionId, revokedAt: null }, { $set: { lastSeenAt: now } })
  }
  return true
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
