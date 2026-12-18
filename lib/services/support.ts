import "server-only"
import { Types } from "mongoose"
import { newEvent } from "../domain/outbox"
import { SUPPORT_LIMIT } from "../domain/support"
import { SupportMessage, User } from "../models"
import { enforceRateLimit } from "../rate-limit"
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
 */

const TOO_MANY = (minutes: number) => `You've sent several messages already. We'll reply to those first; you can write again in ${minutes} minutes.`

export async function sendSupportMessage(input: SupportMessageInput, sender: { userId?: string; ip: string }) {
  await enforceRateLimit(`support-ip:${sender.ip}`, SUPPORT_LIMIT.perIp, SUPPORT_LIMIT.windowMs, TOO_MANY)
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

/** Open messages, oldest first, for /admin/support. Looking at them is recorded: they hold personal details. */
export async function openSupportMessages(viewer: AuditActor, ip?: string) {
  const messages = await SupportMessage.find({ status: "open" }).sort({ createdAt: 1 }).limit(200).lean()
  await recordView({ actor: viewer, action: "support.list", target: { kind: "list", id: "support" }, details: { shown: messages.length }, ip })
  return messages
}

export async function markSupportMessageDone(id: string, adminId: string, now = new Date()) {
  const res = await SupportMessage.updateOne({ _id: id, status: "open" }, { $set: { status: "done", doneAt: now, doneBy: adminId } })
  if (res.matchedCount === 0) throw new AppError("This message is already done, or no longer exists.")
}
