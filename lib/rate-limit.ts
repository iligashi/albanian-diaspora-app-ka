import "server-only"
import { createHmac, hkdfSync } from "node:crypto"
import { isIPv6 } from "node:net"
import { env } from "./env"
import { RateLimit } from "./models"
import { AppError } from "./services/core"

/**
 * Fixed-window rate limits kept in MongoDB, so every server counts the same attempts and a
 * restart or a new instance doesn't reset them. One atomic update per attempt: it starts a
 * new window when there is none or the last one is over, and otherwise adds one.
 * If the database can't be reached, the attempt fails rather than going uncounted.
 */

let hashKey: Buffer | undefined
/** Keys hold emails and IP addresses; only a keyed hash of them is stored. */
function storedId(key: string) {
  hashKey ??= Buffer.from(hkdfSync("sha256", env().SESSION_SECRET, "diaspora-connect-rate-limit", "rate-limit-key", 32))
  const [scope] = key.split(":")
  return `${scope}:${createHmac("sha256", hashKey).update(key).digest("base64url")}`
}

/**
 * The address to count by. One IPv6 connection usually gets a whole /64 network, so counting
 * single addresses would give whoever holds it a fresh limit for each of them.
 */
export function networkOf(ip: string) {
  const mapped = /^::ffff:(\d+(?:\.\d+){3})$/i.exec(ip)
  if (mapped) return mapped[1]
  if (!isIPv6(ip)) return ip
  const [head, tail] = ip.split("%")[0].split("::")
  const before = head ? head.split(":") : []
  const after = tail ? tail.split(":") : []
  const groups = tail === undefined ? before : [...before, ...Array<string>(8 - before.length - after.length).fill("0"), ...after]
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`
}

export type RateLimitResult = { ok: boolean; retryAfterSeconds: number }

export async function rateLimit(key: string, limit: number, windowMs: number, now = new Date()): Promise<RateLimitResult> {
  const fresh = new Date(now.getTime() + windowMs)
  const open = { $gt: ["$resetAt", now] }
  const update = [
    {
      $set: {
        count: { $cond: [open, { $add: ["$count", 1] }, 1] },
        resetAt: { $cond: [open, "$resetAt", fresh] },
      },
    },
  ]
  for (let attempt = 0; ; attempt++) {
    try {
      const window = await RateLimit.collection.findOneAndUpdate({ _id: storedId(key) as never }, update, { upsert: true, returnDocument: "after" })
      if (!window) throw new Error("Rate limit window missing after upsert")
      const count = window.count as number
      const resetAt = window.resetAt as Date
      return count > limit ? { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1000)) } : { ok: true, retryAfterSeconds: 0 }
    } catch (error) {
      // Two first attempts at once can both try to insert; the loser just counts again.
      if (attempt === 0 && (error as { code?: number }).code === 11000) continue
      throw error
    }
  }
}

/** Gives an attempt back, for limits that only count failures: count first, then forgive what succeeded. */
export async function forgiveAttempt(key: string, now = new Date()) {
  await RateLimit.updateOne({ _id: storedId(key), count: { $gt: 0 }, resetAt: { $gt: now } }, { $inc: { count: -1 } })
}

/** Starts a limit afresh, once whoever used it up has been shut out. */
export async function clearLimit(key: string) {
  await RateLimit.deleteOne({ _id: storedId(key) })
}

/** Throws `tooMany(minutes)` as an AppError when over the limit. */
export async function enforceRateLimit(key: string, limit: number, windowMs: number, tooMany: (minutes: number) => string, now = new Date()) {
  const result = await rateLimit(key, limit, windowMs, now)
  if (!result.ok) throw new AppError(tooMany(Math.ceil(result.retryAfterSeconds / 60)))
}
