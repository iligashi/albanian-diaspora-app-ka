import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto"
import { Types } from "mongoose"
import {
  AuditEvent,
  type AuditAction,
  type AuditEventDoc,
  type AuditOutcome,
  type AuditTargetKind,
  type Role,
} from "@/lib/models"
import { AppError, StepUpRequired } from "./core"
import { log } from "../log"

/**
 * The admin audit log (DC-013). Entries are only ever added, numbered 1, 2, 3… and each
 * carries an HMAC over its own content and the previous entry's hash, keyed from AUDIT_KEY
 * (or SESSION_SECRET until that's set). Someone with database access but not the key can't
 * edit, remove, reorder or insert entries without `verifyAuditChain` noticing. Deleting the
 * newest entries leaves a valid shorter chain; the daily job reports the head so that shows
 * outside the database too.
 */

export type AuditActor = { id: string; role: Role; firstName?: string; lastName?: string; email?: string; sessionId?: string }
export type AuditTarget = { kind: AuditTargetKind; id?: string }
export type AuditEntry = {
  actor: AuditActor
  action: AuditAction
  target: AuditTarget
  reason?: string
  details?: Record<string, unknown>
  ip?: string
}

const GENESIS = "genesis"
type KeyId = "a" | "s"

function keyFor(keyId: KeyId) {
  const value = keyId === "a" ? process.env.AUDIT_KEY : process.env.SESSION_SECRET
  if (!value || value.length < 32) throw new Error(keyId === "a" ? "AUDIT_KEY is needed to check these audit entries." : "SESSION_SECRET must be set.")
  return Buffer.from(hkdfSync("sha256", value, "diaspora-connect-audit", "audit-chain", 32))
}
const currentKeyId = (): KeyId => (process.env.AUDIT_KEY ? "a" : "s")

/** JSON with object keys sorted at every level, so the same content always hashes the same. */
function canonical(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (value instanceof Types.ObjectId) return JSON.stringify(value.toString())
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`
  }
  return JSON.stringify(value)
}

/** Everything an entry says, minus its own hash. */
type Hashed = Pick<AuditEventDoc, "seq" | "at" | "actor" | "action" | "outcome" | "target" | "of" | "reason" | "details" | "keyId" | "prevHash">
function hashOf(e: Hashed) {
  const { seq, at, actor, action, outcome, target, of, reason, details, keyId, prevHash } = e
  const body = canonical({ seq, at, actor, action, outcome, target, of: of ?? null, reason: reason ?? null, details: details ?? null, keyId, prevHash })
  return createHmac("sha256", keyFor(keyId as KeyId)).update(body).digest("base64url")
}

const clip = (s: string | undefined, max: number) => (s === undefined ? undefined : s.slice(0, max))

function isDuplicateKey(error: unknown) {
  return typeof error === "object" && error !== null && (error as { code?: number }).code === 11000
}

/**
 * Appends on this server take turns, so a burst of them doesn't race for the next number
 * (under load, retries alone run out). Several servers still can; the retry below settles that.
 */
let queue: Promise<unknown> = Promise.resolve()
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work)
  queue = run.catch(() => undefined)
  return run
}

/** Adds one entry at the end of the chain. Throws if it can't be written. */
export function recordAudit(entry: AuditEntry & { outcome: AuditOutcome; of?: number }, now = new Date()) {
  return inTurn(() => append(entry, now))
}

async function append(entry: AuditEntry & { outcome: AuditOutcome; of?: number }, now: Date) {
  const actor = {
    id: new Types.ObjectId(entry.actor.id),
    role: entry.actor.role,
    name: clip([entry.actor.firstName, entry.actor.lastName].filter(Boolean).join(" ") || undefined, 120),
    email: clip(entry.actor.email, 200),
    sessionId: clip(entry.actor.sessionId, 64),
    ip: clip(entry.ip, 64),
  }
  const target = { kind: entry.target.kind, id: clip(entry.target.id, 64) }
  // Two servers appending at once may both pick the next number; the unique index lets one
  // win and the other goes again on top of it, after a short random pause.
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt))
    const last = await AuditEvent.findOne({}, { seq: 1, hash: 1 }).sort({ seq: -1 }).lean()
    const fields: Hashed = {
      seq: (last?.seq ?? 0) + 1,
      at: now,
      actor,
      action: entry.action,
      outcome: entry.outcome,
      target,
      of: entry.of,
      reason: clip(entry.reason, 300),
      details: entry.details,
      keyId: currentKeyId(),
      prevHash: last?.hash ?? GENESIS,
    }
    try {
      const created = await AuditEvent.create({ ...fields, hash: hashOf(fields) })
      return created.seq
    } catch (error) {
      if (!isDuplicateKey(error)) throw error
    }
  }
  throw new Error("Couldn't add to the audit log: too many entries at once. Try again.")
}

/**
 * Runs an admin change with its audit trail: a "requested" entry first (if that can't be
 * written, nothing happens), then "succeeded", "denied" (a fresh code was needed) or "failed".
 * Put the step-up check and input parsing inside `work`, so refused attempts are recorded too.
 */
export async function audited<T>(entry: AuditEntry, work: () => Promise<T>, summarize?: (result: T) => Record<string, unknown> | undefined): Promise<T> {
  const requested = await recordAudit({ ...entry, outcome: "requested" })
  const outcome = (outcome: AuditOutcome, details?: Record<string, unknown>) =>
    recordAudit({ actor: entry.actor, action: entry.action, target: entry.target, ip: entry.ip, outcome, of: requested, details }).catch((error: unknown) => {
      // The change itself stands; the "requested" entry shows it was attempted.
      log.error("audit", "couldn't record an outcome", { seq: requested, outcome, error })
    })
  let result: T
  try {
    result = await work()
  } catch (error) {
    if (error instanceof StepUpRequired) await outcome("denied", { reason: "step_up_required" })
    else await outcome("failed", { error: error instanceof AppError ? error.message.slice(0, 300) : "Unexpected error" })
    throw error
  }
  await outcome("succeeded", summarize?.(result))
  return result
}

/** Records that an admin looked at personal data. Never stops the page: a failure is logged. */
export async function recordView(entry: AuditEntry) {
  try {
    await recordAudit({ ...entry, outcome: "viewed" })
  } catch (error) {
    log.error("audit", "couldn't record a view", { action: entry.action, error })
  }
}

export type ChainCheck =
  | { ok: true; entries: number; head: string | null }
  | { ok: false; entries: number; head: string | null; brokenAt: number; problem: string }

function sameHash(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Walks the whole log in order and checks numbering, links and hashes. */
export async function verifyAuditChain(): Promise<ChainCheck> {
  let expected = 1
  let prevHash = GENESIS
  let head: string | null = null
  const cursor = AuditEvent.find().sort({ seq: 1 }).lean().cursor()
  for await (const e of cursor) {
    const broken = (problem: string): ChainCheck => ({ ok: false, entries: expected - 1, head, brokenAt: e.seq, problem })
    if (e.seq !== expected) return broken(e.seq > expected ? `Entries ${expected}–${e.seq - 1} are missing` : `Entry ${e.seq} is out of order`)
    if (e.prevHash !== prevHash) return broken(`Entry ${e.seq} doesn't follow on from entry ${e.seq - 1}`)
    let hash: string
    try {
      hash = hashOf(e)
    } catch (error) {
      return broken(error instanceof Error ? error.message : "Can't check this entry")
    }
    if (!sameHash(hash, e.hash)) return broken(`Entry ${e.seq} was changed after it was written`)
    prevHash = e.hash
    head = e.hash
    expected++
  }
  return { ok: true, entries: expected - 1, head }
}

/** The daily job's step: throws (so support is alerted) if the chain is broken. */
export async function checkAuditChain() {
  const check = await verifyAuditChain()
  if (!check.ok) throw new Error(`Audit log broken at entry ${check.brokenAt}: ${check.problem}`)
  return { entries: check.entries, head: check.head?.slice(0, 16) ?? null }
}

export const AUDIT_PAGE_SIZE = 50

/** Newest first, for the admin audit page. `before` pages back by seq. */
export async function findAuditEvents(opts: { actorId?: string; targetId?: string; before?: number } = {}) {
  const filter: Record<string, unknown> = {}
  if (opts.actorId && Types.ObjectId.isValid(opts.actorId)) filter["actor.id"] = new Types.ObjectId(opts.actorId)
  if (opts.targetId) filter["target.id"] = opts.targetId.slice(0, 64)
  if (opts.before) filter.seq = { $lt: opts.before }
  return AuditEvent.find(filter).sort({ seq: -1 }).limit(AUDIT_PAGE_SIZE).lean()
}
