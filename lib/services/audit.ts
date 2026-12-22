import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto"
import { Types } from "mongoose"
import {
  AUDIT_TARGET_ID_MAX,
  AuditCheckpoint,
  AuditEvent,
  JobRun,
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
 * newest entries leaves a valid shorter chain, so each daily check is also held against a
 * checkpoint: the highest count found intact so far, and the head at that point. Checking by
 * hand: docs/operations/audit-log-verification.md.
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

/** JSON with object keys sorted at every level, so the same content always hashes the same. Half an emoji (text cut mid-character) counts as U+FFFD, which is how the database stores it. */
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
  return JSON.stringify(typeof value === "string" ? value.toWellFormed() : value)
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
  const target = { kind: entry.target.kind, id: clip(entry.target.id, AUDIT_TARGET_ID_MAX) }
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

/** An entry count and chain head (or its first characters) noted earlier, to hold the log against. */
export type ChainAnchor = { entries: number; head: string }
export type ChainProblem = { seq: number; problem: string }
export type ChainCheck =
  | { ok: true; entries: number; head: string | null }
  /** `brokenAt` and `problem` are the first of `problems`, which lists at most MAX_PROBLEMS of the `found`. */
  | { ok: false; entries: number; head: string | null; brokenAt: number; problem: string; problems: ChainProblem[]; found: number }

const MAX_PROBLEMS = 20

function sameHash(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * Walks the whole log in order and checks numbering, links and hashes, carrying on after a
 * problem so the extent of the damage shows. The chain alone can't tell that its newest
 * entries were deleted, or that all of it was replaced by an older copy; `anchor` can.
 */
export async function verifyAuditChain(anchor?: ChainAnchor): Promise<ChainCheck> {
  const problems: ChainProblem[] = []
  let found = 0
  const report = (seq: number, problem: string) => {
    found++
    if (problems.length < MAX_PROBLEMS) problems.push({ seq, problem })
  }
  let entries = 0
  let lastSeq = 0
  let head: string | null = null
  const cursor = AuditEvent.find().sort({ seq: 1 }).lean().cursor()
  for await (const e of cursor) {
    const problem = problemWith(e, lastSeq, head ?? GENESIS)
    if (problem) report(e.seq, problem)
    else if (anchor && e.seq === anchor.entries && !e.hash.startsWith(anchor.head)) report(e.seq, `Entry ${e.seq} isn't the one recorded earlier: the log was replaced from here or before`)
    entries++
    lastSeq = e.seq
    head = e.hash
  }
  if (anchor && lastSeq < anchor.entries) report(lastSeq + 1, `The newest entries are gone: the log had ${anchor.entries}, now it ends at ${lastSeq}`)
  if (found === 0) return { ok: true, entries, head }
  return { ok: false, entries, head, brokenAt: problems[0].seq, problem: problems[0].problem, problems, found }
}

/** What's wrong with an entry, given the one before it, or null. Only the first thing: one cause often shows several ways. */
function problemWith(e: Hashed & { hash: string }, lastSeq: number, prevHash: string) {
  if (e.seq !== lastSeq + 1) return e.seq > lastSeq ? `Entries ${lastSeq + 1}–${e.seq - 1} are missing` : `Entry ${e.seq} is out of order`
  if (e.prevHash !== prevHash) return `Entry ${e.seq} doesn't follow on from entry ${e.seq - 1}`
  try {
    return sameHash(hashOf(e), e.hash) ? null : `Entry ${e.seq} was changed after it was written`
  } catch (error) {
    return error instanceof Error ? error.message : "Can't check this entry"
  }
}

const CHECKPOINT_ID = "auditLog"

/**
 * Moves the checkpoint on from `from` (undefined: there is none yet). False if it's no longer
 * there, because an overlapping check moved it first: then the log has to be held against the
 * new one before anything is recorded. So it only ever moves forward.
 */
async function moveCheckpoint(from: ChainAnchor | undefined, { entries, head }: ChainAnchor): Promise<boolean> {
  const to = { entries, head, checkedAt: new Date() }
  if (from) {
    const { matchedCount } = await AuditCheckpoint.updateOne({ _id: CHECKPOINT_ID, entries: from.entries, head: from.head }, { $set: to })
    return matchedCount === 1
  }
  try {
    await AuditCheckpoint.create({ _id: CHECKPOINT_ID, ...to })
    return true
  } catch (error) {
    if (isDuplicateKey(error)) return false
    throw error
  }
}

/** The furthest any recorded daily run found the log intact: where checks were kept before the checkpoint existed. */
async function furthestJobRun(): Promise<ChainAnchor | undefined> {
  const intact = { name: "auditLog", outcome: "ok", "result.entries": { $gt: 0 } }
  const [furthest] = await JobRun.aggregate<ChainAnchor>([
    { $match: { job: "daily", steps: { $elemMatch: intact } } },
    { $unwind: "$steps" },
    { $replaceWith: "$steps" },
    { $match: intact },
    { $sort: { "result.entries": -1 } },
    { $limit: 1 },
    { $project: { entries: "$result.entries", head: "$result.head" } },
  ])
  return furthest
}

/**
 * What the log must still hold. On first use it's carried over from the job runs, and saved
 * before the log is checked: if that check fails, the runs expire but the evidence doesn't.
 */
async function checkpoint(): Promise<ChainAnchor | undefined> {
  const saved = await AuditCheckpoint.findById(CHECKPOINT_ID).lean()
  if (saved) return saved
  const earlier = await furthestJobRun()
  if (earlier && !(await moveCheckpoint(undefined, earlier))) return checkpoint()
  return earlier
}

/**
 * The daily job's step: throws (so support is alerted) if the chain is broken, or the log no
 * longer holds what the checkpoint says. Only an intact log moves the checkpoint. It's in the
 * same database, so someone who can edit both can still hide it; the copy to trust is outside
 * (docs/operations/audit-log-verification.md).
 */
export async function checkAuditChain() {
  // Goes round again only when an overlapping check moved the checkpoint meanwhile.
  for (;;) {
    const anchor = await checkpoint()
    const check = await verifyAuditChain(anchor)
    if (!check.ok) throw new Error(`Audit log broken at entry ${check.brokenAt}: ${check.problem}`)
    const current = check.head ? await moveCheckpoint(anchor, { entries: check.entries, head: check.head }) : !(await AuditCheckpoint.exists({ _id: CHECKPOINT_ID }))
    if (current) return { entries: check.entries, head: check.head?.slice(0, 16) ?? null }
  }
}

/** Numbers of the "requested" entries that never got an outcome: the server stopped part way, or couldn't write it. */
export async function changesWithoutOutcome() {
  const [requested, answered] = await Promise.all([
    AuditEvent.find({ outcome: "requested" }, { seq: 1 }).sort({ seq: 1 }).lean(),
    AuditEvent.find({ of: { $exists: true } }, { of: 1 }).lean(),
  ])
  const done = new Set(answered.map((e) => e.of))
  return requested.map((e) => e.seq).filter((seq) => !done.has(seq))
}

export const AUDIT_PAGE_SIZE = 50

/** Newest first, for the admin audit page. `before` pages back by seq. */
export async function findAuditEvents(opts: { actorId?: string; targetId?: string; before?: number } = {}) {
  const filter: Record<string, unknown> = {}
  if (opts.actorId && Types.ObjectId.isValid(opts.actorId)) filter["actor.id"] = new Types.ObjectId(opts.actorId)
  if (opts.targetId) filter["target.id"] = opts.targetId.slice(0, AUDIT_TARGET_ID_MAX)
  if (opts.before) filter.seq = { $lt: opts.before }
  return AuditEvent.find(filter).sort({ seq: -1 }).limit(AUDIT_PAGE_SIZE).lean()
}
