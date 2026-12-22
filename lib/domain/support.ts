/** What a help-page message is about (lib/services/support.ts). Pure, so the form can use it too. */
export const SUPPORT_TOPICS = ["order", "payment", "account", "privacy", "shop", "other"] as const
export type SupportTopic = (typeof SUPPORT_TOPICS)[number]

export const SUPPORT_TOPIC_LABELS: Record<SupportTopic, string> = {
  order: "An order or booking",
  payment: "A payment or refund",
  account: "Signing in or my account",
  privacy: "My personal data or privacy",
  shop: "Selling on DiasporaConnect",
  other: "Something else",
}

/** Messages one sender can send in a window, so the form can't be used to flood support. */
export const SUPPORT_LIMIT = { perIp: 5, perAccount: 5, windowMs: 60 * 60 * 1000 } as const

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/**
 * How soon each kind of message should get its first reply, in clock hours from when it was
 * sent (docs/operations/escalation-plan.md). Past it, the message is marked on the page and
 * the scheduled job alerts every admin.
 */
export const SUPPORT_REPLY_TARGET_HOURS: Record<SupportTopic, number> = { order: 12, payment: 24, account: 48, privacy: 24, shop: 48, other: 48 }

/** The latest a message about `topic` can have been sent for its reply to be overdue at `now`. */
export function replyOverdueSince(topic: SupportTopic, now: Date) {
  return new Date(now.getTime() - SUPPORT_REPLY_TARGET_HOURS[topic] * HOUR_MS)
}

/** Whether an open message has gone without a first reply for longer than its target. */
export function isReplyOverdue(message: { status: string; topic: string; createdAt: Date; respondedAt?: Date | null }, now: Date) {
  return message.status === "open" && !message.respondedAt && message.createdAt <= replyOverdueSince(message.topic as SupportTopic, now)
}

/** The queues on /admin/support. A message is open until it's done; an open one is answered once someone replied. */
export const SUPPORT_VIEWS = ["waiting", "answered", "mine", "done"] as const
export type SupportView = (typeof SUPPORT_VIEWS)[number]

/** Time between two moments in one rounded-down unit: "under an hour", "3 hours", "2 days". */
export function describeWait(from: Date, to: Date) {
  const ms = to.getTime() - from.getTime()
  if (ms < HOUR_MS) return "under an hour"
  const [n, unit] = ms < 2 * DAY_MS ? [Math.floor(ms / HOUR_MS), "hour"] : [Math.floor(ms / DAY_MS), "day"]
  return `${n} ${unit}${n === 1 ? "" : "s"}`
}

/**
 * How long a message is kept, from when it was sent (open) or marked done. Open ones are
 * bounded too, so an unanswered message doesn't keep someone's details forever; at that
 * age it's long past any reply (docs/architecture/data-ownership.md, "Support messages").
 */
export const SUPPORT_RETENTION_MS = { open: 365 * DAY_MS, done: 365 * DAY_MS } as const
