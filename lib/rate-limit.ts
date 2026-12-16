import "server-only"
import { createHmac, hkdfSync } from "node:crypto"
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

/** Throws `tooMany(minutes)` as an AppError when over the limit. */
export async function enforceRateLimit(key: string, limit: number, windowMs: number, tooMany: (minutes: number) => string, now = new Date()) {
  const result = await rateLimit(key, limit, windowMs, now)
  if (!result.ok) throw new AppError(tooMany(Math.ceil(result.retryAfterSeconds / 60)))
}
