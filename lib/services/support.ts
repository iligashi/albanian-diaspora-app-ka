import "server-only"
import { Types } from "mongoose"
import { newEvent } from "../domain/outbox"
import { describeWait, replyOverdueSince, SUPPORT_LIMIT, SUPPORT_RETENTION_MS, SUPPORT_TOPICS, type SupportView } from "../domain/support"
import { log } from "../log"
import { SupportMessage, User } from "../models"
import { enforceRateLimit, networkOf } from "../rate-limit"
import type { SupportMessageInput } from "../validation"
import { recordView, type AuditActor } from "./audit"
import { AppError, newCorrelationId, notify, notifyAdmins } from "./core"
import { dispatchSoon, relaySoon } from "./outbox-relay"

/**
 * Messages from the help page (/help) to support. Anyone can write, signed in or not;
 * signed-in senders are linked to their account, which gives their name and email, so a
 * message can't claim to be from someone else's account. Every admin is told of each one,
 * through the outbox: the message is stored with its event, so once it's stored the
 * sender is done, and telling admins is retried until it goes through.
 *
 * Admins work through them on /admin/support: someone takes a message, replies by email
 * and marks it answered, then done. Each step is stamped with who and when.
 */

const TOO_MANY = (minutes: number) => `You've sent several messages already. We'll reply to those first; you can write again in ${minutes} minutes.`

export async function sendSupportMessage(input: SupportMessageInput, sender: { userId?: string; ip: string }) {
  await enforceRateLimit(`support-ip:${networkOf(sender.ip)}`, SUPPORT_LIMIT.perIp, SUPPORT_LIMIT.windowMs, TOO_MANY)
  let from: { user?: string; name: string; email: string }
  if (sender.userId) {
    await enforceRateLimit(`support-user:${sender.userId}`, SUPPORT_LIMIT.perAccount, SUPPORT_LIMIT.windowMs, TOO_MANY)
    const user = await User.findById(sender.userId).select("firstName lastName email").lean()
    if (!user) throw new AppError("Account not found. Sign in again.")
    from = { user: sender.userId, name: `${user.firstName} ${user.lastName}`, email: user.email }
  } else {
    if (!input.name || !input.email) throw new AppError("Add your name and email, so we can reply.")
    from = { name: input.name, email: input.email }
  }

  const _id = new Types.ObjectId()
  // No personal details in the event: the consumer reads them from the message.
  const received = newEvent({ type: "support_message.received", producer: "support", aggregate: { type: "support_message", id: _id.toString() }, correlationId: newCorrelationId(), data: { topic: input.topic } })
  await SupportMessage.create({ _id, ...from, topic: input.topic, reference: input.reference, message: input.message, outbox: [received] })
  // Best effort, so admins hear now; whatever fails here, the scheduled job retries. Neither throws.
  await relaySoon(SupportMessage, _id)
  await dispatchSoon(SupportMessage, _id)
  return _id.toString()
}

/**
 * Tells every admin about a message, and a signed-in sender that it arrived. Run by the
 * outbox consumer of `support_message.received`; keyed by message, so a retry can't
 * repeat a notice. A message already removed has no one left to tell about.
 */
export async function announceSupportMessage(id: string) {
  const message = await SupportMessage.findById(id).select("user name topic reference").lean()
  if (!message) return
  await notifyAdmins("New support message", `${message.name} wrote about ${message.reference ?? message.topic}.`, `support:${id}`, "/admin/support")
  if (message.user) await notify(message.user, "We got your message", "Support will reply by email.", "/help", `support-received:${id}`)
}

/**
 * Tells an admin that another one gave them a message. Run by the outbox consumer of
 * `support_message.assigned`, keyed by event. Skipped if it has moved on since.
 */
export async function announceAssignment(id: string, ownerId: string, eventId: string) {
  const message = await SupportMessage.findOne({ _id: id, status: "open", assignedTo: ownerId }).select("name topic reference").lean()
  if (!message) return
  await notify(ownerId, "A support message is yours", `${message.name} wrote about ${message.reference ?? message.topic}.`, "/admin/support?view=mine", `support-assigned:${eventId}`)
}

const LIST_LIMIT = 200

/**
 * Alerts every admin, once, about each open message past its reply target
 * (docs/operations/escalation-plan.md). Run by the scheduled job. Marked after sending, and
 * each notice is keyed by message, so a run that stops part way is finished by the next
 * without repeating one, and overlapping runs are safe. One that fails doesn't stop the rest.
 */
export async function escalateOverdueReplies(now = new Date()) {
  const overdue = await SupportMessage.find({
    status: "open",
    respondedAt: null,
    overdueAlertedAt: null,
    $or: SUPPORT_TOPICS.map((topic) => ({ topic, createdAt: { $lte: replyOverdueSince(topic, now) } })),
  })
    .select("name topic reference createdAt")
    .sort({ createdAt: 1 })
    .limit(LIST_LIMIT)
    .lean()
  const summary = { alerted: 0, failed: 0 }
  for (const m of overdue) {
    try {
      await notifyAdmins("Support message without a reply", `${m.name} wrote about ${m.reference ?? m.topic} and has waited ${describeWait(m.createdAt, now)}.`, `support-overdue:${m._id}`, "/admin/support")
      await SupportMessage.updateOne({ _id: m._id }, { $set: { overdueAlertedAt: now } })
      summary.alerted++
    } catch (error) {
      summary.failed++
      log.error("support", "couldn't alert admins about an overdue reply; the next run tries again", { message: m._id, error })
    }
  }
  return summary
}

/** What each queue holds. `null` also matches messages from before the field existed. */
const queueFilter = (view: SupportView, adminId: string) =>
  ({
    waiting: { status: "open" as const, respondedAt: null },
    answered: { status: "open" as const, respondedAt: { $ne: null } },
    mine: { status: "open" as const, assignedTo: adminId },
    done: { status: "done" as const },
  })[view]

type Person = { _id: Types.ObjectId; firstName: string; lastName: string; role: string; status: string }

/**
 * One queue for /admin/support: open messages oldest first, done ones latest first, with
 * who took, answered and closed each. Looking is recorded: messages hold personal details.
 */
export async function listSupportMessages(viewer: AuditActor, view: SupportView, ip?: string) {
  const messages = await SupportMessage.find(queueFilter(view, viewer.id))
    .sort(view === "done" ? { doneAt: -1 } : { createdAt: 1 })
    .limit(LIST_LIMIT)
    .lean()
  const ids = messages.flatMap((m) => [m.assignedTo, m.respondedBy, m.doneBy]).filter((id) => id != null)
  const people = await User.find({ _id: { $in: ids } }).select("firstName lastName role status").lean<Person[]>()
  const byId = new Map(people.map((p) => [p._id.toString(), { id: p._id.toString(), name: `${p.firstName} ${p.lastName}`, active: p.role === "admin" && p.status === "active" }]))
  const person = (id?: Types.ObjectId | null) => (id ? (byId.get(id.toString()) ?? { id: id.toString(), name: "A removed account", active: false }) : undefined)
  await recordView({ actor: viewer, action: "support.list", target: { kind: "list", id: "support" }, details: { view, shown: messages.length }, ip })
  return messages.map((m) => ({ ...m, owner: person(m.assignedTo), responder: person(m.respondedBy), closer: person(m.doneBy) }))
}

/** How many open messages each queue holds, for its tab. */
export async function supportCounts(adminId: string) {
  const count = (view: SupportView) => SupportMessage.countDocuments(queueFilter(view, adminId))
  const [waiting, answered, mine] = await Promise.all([count("waiting"), count("answered"), count("mine")])
  return { waiting, answered, mine }
}

/** Admins a message can be given to. */
export async function supportOwners() {
  const admins = await User.find({ role: "admin", status: "active" }).select("firstName lastName").sort({ firstName: 1, lastName: 1 }).lean()
  return admins.map((a) => ({ id: a._id.toString(), name: `${a.firstName} ${a.lastName}` }))
}

const CHANGED = "This message changed since you opened the page. Reload to see where it stands."

/**
 * Gives an open message to an admin, or to nobody. `from` is the owner the page showed, so
 * of two admins taking the same message only one gets it. A new owner who didn't take it
 * themselves is told, through the outbox. Returns the new owner's name.
 */
export async function assignSupportMessage(id: string, { from, to, by }: { from: string | null; to: string | null; by: string }, now = new Date()) {
  const owner = to ? await User.findOne({ _id: to, role: "admin", status: "active" }).select("firstName lastName").lean() : null
  if (to && !owner) throw new AppError("Choose an admin with an active account.")
  const assigned = newEvent({ type: "support_message.assigned", producer: "support", aggregate: { type: "support_message", id }, correlationId: newCorrelationId(), data: { to } })
  const tell = to !== null && to !== by && to !== from
  const res = await SupportMessage.updateOne(
    { _id: id, status: "open", assignedTo: from },
    to ? { $set: { assignedTo: to, assignedAt: now }, ...(tell ? { $push: { outbox: assigned } } : {}) } : { $unset: { assignedTo: 1, assignedAt: 1 } },
  )
  if (res.matchedCount === 0) throw new AppError(CHANGED)
  if (tell) {
    // Best effort, as when a message arrives: the scheduled job retries. Neither throws.
    await relaySoon(SupportMessage, id)
    await dispatchSoon(SupportMessage, id)
  }
  return owner ? `${owner.firstName} ${owner.lastName}` : null
}

/** Records the first reply, once. Whoever replied to a message nobody had taken becomes its owner. */
export async function markSupportMessageAnswered(id: string, adminId: string, now = new Date()) {
  const message = await SupportMessage.findOne({ _id: id, status: "open", respondedAt: null }).select("assignedTo").lean()
  if (!message) throw new AppError("This message is already answered or done, or no longer exists.")
  const assignedTo = message.assignedTo ?? null
  const res = await SupportMessage.updateOne(
    { _id: id, status: "open", respondedAt: null, assignedTo },
    { $set: { respondedAt: now, respondedBy: adminId, ...(assignedTo ? {} : { assignedTo: adminId, assignedAt: now }) } },
  )
  if (res.matchedCount === 0) throw new AppError(CHANGED)
}

export async function markSupportMessageDone(id: string, adminId: string, now = new Date()) {
  const res = await SupportMessage.updateOne({ _id: id, status: "open" }, { $set: { status: "done", doneAt: now, doneBy: adminId } })
  if (res.matchedCount === 0) throw new AppError("This message is already done, or no longer exists.")
}

/**
 * Puts a done message back where it was: answered if someone had replied, else waiting.
 * Refused once it's older than open messages are kept, as MongoDB would delete it at once.
 */
export async function reopenSupportMessage(id: string, now = new Date()) {
  const res = await SupportMessage.updateOne(
    { _id: id, status: "done", createdAt: { $gt: new Date(now.getTime() - SUPPORT_RETENTION_MS.open) } },
    { $set: { status: "open" }, $unset: { doneAt: 1, doneBy: 1 } },
  )
  if (res.matchedCount === 0) throw new AppError("This message can't be reopened: it's already open, was sent over a year ago, or no longer exists.")
}
